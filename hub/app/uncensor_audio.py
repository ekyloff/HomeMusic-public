"""Automatic uncensored-version search, candidate GPU verification, and safe auto-replacement for `censored_audio`.

For tracks where GPU vocal analysis detected censorship (`TidyProposal(kind="censored_audio", state="open")`):
1. Searches uncensored reupload sources (`yt_reupload`, `soundcloud`) and alternative audio providers.
2. Skips candidates already evaluated in `candidate_checks` for that track (zero redundant downloads).
3. Downloads each candidate into a short-lived `TemporaryDirectory` (deleted immediately after inspection — never kept
   on disk or sent to `.trash`).
4. Evaluates acoustic likeness (`Chromaprint`) + GPU vocal stem/lyrics/censor check (`embedder /vocal/analyze-bytes`)
   and saves a lightweight `CandidateCheck` row (`clean` | `censored` | `wrong_audio` | `wrong_lyrics` | `error`) so
   the file picker (`FindFile`) immediately displays AI badges for every checked candidate.
5. When a verified `clean` candidate matches the studio recording (`likeness >= SAME_AUDIO`) and «Замена треков с
   цензурой» trust is `"auto"`, replaces the main file via `upgrade.take_picked` (moving the old censored file to
   `.trash` for 30 days, preserving Navidrome IDs/likes/playlists, and recording the replacement in the journal).
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from pathlib import Path
from tempfile import TemporaryDirectory

from sqlalchemy import func, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app import activity, audit, background_policy, host_guard, listen, relay, vocal
from app.ai import gpu_arbiter
from app.config import get_settings
from app.db import session_scope
from app.errors import EXTERNAL_ERRORS
from app.events import bus
from app.identity.recordings import SAME_AUDIO
from app.jobs.scan_schedule import enqueue_scan
from app.library import acoustic, probe, quality, upgrade
from app.library.files import main_of
from app.library.importer import TrackAlreadyFiled
from app.library.layout import library_abs
from app.lyrics import service as lyrics_service
from app.mixes import embedder
from app.models.accounts import User
from app.models.base import utcnow
from app.models.library import CandidateCheck, Track, TrackAudioAnalysis, TrackFile
from app.models.tidy import TidyProposal, TidyRun
from app.providers.base import Candidate, TrackQuery, file_ref
from app.providers.reuploads import order_reuploads
from app.services import svc
from app.tidy import autopilot, vocal_match

log = logging.getLogger(__name__)

MAX_CANDIDATES_PER_TRACK = 6
MAX_TRACKS_PER_BATCH = 2
MIN_AUTO_BITRATE_RATIO = 0.58  # MP3-equivalent ratio (baseline capped at 320 -> accepts Opus >=128, AAC >=144, MP3 >=192)
BASELINE_MAX_RANK = 320  # cap FLAC (rank=10000) baseline so a clean 320 MP3 / 128 Opus / 144 AAC can replace a censored FLAC
RECONCILE_SKIP_COOLDOWN_S = 6 * 3600
_reconcile_skip: dict[tuple[int, str], float] = {}


def _clock(ms: int) -> str:
    sec = max(0, ms // 1000)
    return f"{sec // 60}:{sec % 60:02d}"


def _fmt_quality(codec: str | None, bitrate_kbps: int | None) -> str:
    parts = [(codec or "").upper(), f"{bitrate_kbps} kbps" if bitrate_kbps else ""]
    return " ".join(p for p in parts if p) or "аудио"


async def checks_for_track(s: AsyncSession, track_id: int) -> list[CandidateCheck]:
    """Return all cached AI candidate checks for `track_id` (most recent first)."""
    return list((await s.execute(
        select(CandidateCheck)
        .where(CandidateCheck.track_id == track_id)
        .order_by(CandidateCheck.checked_at.desc())
    )).scalars())


async def _likeness(mine: Path, other: Path) -> float | None:
    a, b = await asyncio.gather(acoustic.of_file(mine), acoustic.of_file(other))
    return round(await asyncio.to_thread(acoustic.likeness, a[0], b[0]), 3) if a and b else None


async def _save_check(
    s: AsyncSession,
    *,
    track_id: int,
    cand: Candidate,
    verdict: str,
    detail: str,
    codec: str | None = None,
    bitrate_kbps: int | None = None,
    duration_s: int | None = None,
    likeness: float | None = None,
    censor_count: int = 0,
) -> None:
    ref = file_ref(cand.provider, cand.provider_id)
    now = utcnow()
    stmt = insert(CandidateCheck).values(
        track_id=track_id,
        ref=ref,
        provider=cand.provider[:40],
        title=(cand.title or "")[:300],
        artist=(cand.artist or "")[:300],
        duration_s=duration_s if duration_s is not None else cand.duration_s,
        codec=(codec or None),
        bitrate_kbps=bitrate_kbps if bitrate_kbps is not None else cand.bitrate_kbps,
        verdict=verdict[:24],
        likeness=likeness,
        censor_count=censor_count,
        detail=detail[:300],
        checked_at=now,
    ).on_conflict_do_update(
        index_elements=[CandidateCheck.track_id, CandidateCheck.ref],
        set_={
            "codec": codec or None,
            "bitrate_kbps": bitrate_kbps if bitrate_kbps is not None else cand.bitrate_kbps,
            "duration_s": duration_s if duration_s is not None else cand.duration_s,
            "verdict": verdict[:24],
            "likeness": likeness,
            "censor_count": censor_count,
            "detail": detail[:300],
            "checked_at": now,
        },
    )
    await s.execute(stmt)
    await s.flush()


async def _search_candidates(
    track: Track,
    current_file: TrackFile,
    already_refs: set[str],
    *,
    yandex_id: str | None = None,
) -> list[Candidate]:
    """Search reupload and alternative providers for uncensored candidates, deduplicated and duration-filtered."""
    query = TrackQuery(
        artist=track.artist,
        title=track.title,
        duration_s=track.duration_s,
        explicit=True,
        yandex_id=yandex_id,
    )
    reup_names = {p.name for p in svc.reupload_providers()}
    ordered_providers = [
        *svc.reupload_providers(),
        *(p for name, p in svc.providers.items() if name not in reup_names),
    ]
    raw_reups: list[Candidate] = []
    raw_others: list[Candidate] = []
    for provider in ordered_providers:
        try:
            found = await provider.search(query, limit=6)
        except (*EXTERNAL_ERRORS, ValueError) as exc:
            log.debug("uncensor: %s search failed for %s: %r", provider.name, track.id, exc)
            continue
        if provider.name in reup_names:
            raw_reups.extend(found)
        else:
            raw_others.extend(found)

    ordered = [*order_reuploads(raw_reups), *raw_others]
    seen: set[str] = set(already_refs)
    cur_url = (current_file.source_url or "").strip()
    out: list[Candidate] = []
    for cand in ordered:
        ref = file_ref(cand.provider, cand.provider_id)
        if ref in seen:
            continue
        if cur_url and cand.page_url and cand.page_url.strip() == cur_url:
            continue
        if track.duration_s and cand.duration_s:
            tol = max(12, round(track.duration_s * 0.08))
            if abs(cand.duration_s - track.duration_s) > tol:
                continue
        seen.add(ref)
        out.append(cand)
        if len(out) >= MAX_CANDIDATES_PER_TRACK:
            break
    return out


def _bitrate_acceptable(old_file: TrackFile, new_codec: str | None, new_kbps: int | None) -> bool:
    """Codec-aware quality check using MP3-equivalent ranks (Opus 1.6x, AAC 1.3x) with FLAC baseline capped at 320."""
    new_rank = quality.rank(new_codec, new_kbps)
    if new_rank is None or new_rank >= 10_000:
        return True
    old_rank = quality.rank(old_file.codec, old_file.bitrate_kbps)
    if old_rank is None or old_rank <= 0:
        return new_rank >= 160
    baseline = min(old_rank, BASELINE_MAX_RANK)
    return new_rank >= max(160, round(baseline * MIN_AUTO_BITRATE_RATIO))


async def _apply_clean_replacement(
    *,
    proposal_id: int,
    actor_id: int,
    snapshot_track: Track,
    snapshot_file: TrackFile,
    cand: Candidate,
    dl_path: Path,
    info: probe.ProbeInfo,
    alike: float,
    res: embedder.VocalAnalysis,
    run_id: int | None = None,
) -> bool:
    """Atomically replace a censored file with a verified clean file, recording full `undo_json` and `run_id`."""
    fmt = _fmt_quality(info.codec, info.bitrate_kbps)
    try:
        async with session_scope() as s:
            live_track = await s.get(Track, snapshot_track.id)
            live_file = await main_of(s, snapshot_track.id)
            live_prop = await s.get(TidyProposal, proposal_id)
            if (
                live_track is None
                or live_file is None
                or live_file.uid != snapshot_file.uid
                or live_prop is None
                or live_prop.state != "open"
            ):
                return False
            prev_analysis = await s.get(TrackAudioAnalysis, snapshot_file.uid)
            prev_hits = list(prev_analysis.censor_hits_json) if prev_analysis is not None else []
            effective_run_id = run_id
            if effective_run_id is None:
                run_row = TidyRun(found=1, done=1, finished_at=utcnow())
                s.add(run_row)
                await s.flush()
                effective_run_id = run_row.id
            reason = f"Автозамена на версию без цензуры ({cand.provider}, {fmt})"
            with audit.as_actor(
                "ai",
                label="BS-RoFormer + Whisper",
                reason=reason,
                ref_type="tidy_proposal",
                ref_id=proposal_id,
            ):
                upgrade_row = await upgrade.take_picked(
                    s,
                    actor_id,
                    live_track,
                    dl_path,
                    codec=info.codec,
                    bitrate_kbps=info.bitrate_kbps,
                    provider=cand.provider,
                    source_url=cand.page_url,
                    duration_s=info.duration_s,
                    likeness=alike,
                    expected_file_uid=snapshot_file.uid,
                    note=f"автозамена версии без цензуры ({cand.provider}, {fmt})",
                )
            new_file = await main_of(s, live_track.id)
            if new_file is not None:
                new_req = await vocal.prepare_vocal_request(s, live_track, new_file)
                await vocal.apply_vocal_result(s, live_track, new_file, new_req, res)
            live_prop.state = "accepted"
            live_prop.auto = True
            live_prop.sure = True
            live_prop.by = "ai"
            live_prop.run_id = effective_run_id
            live_prop.decided_at = utcnow()
            live_prop.decided_by = None
            live_prop.why = reason
            live_prop.undo_json = {
                "replaced": True,
                "file_uid": snapshot_file.uid,
                "new_file_uid": new_file.uid if new_file is not None else None,
                "upgrade_id": upgrade_row.id if upgrade_row is not None else None,
                "was_event_id": upgrade_row.was_event_id if upgrade_row is not None else None,
                "prev_hits": prev_hits,
            }
            live_prop.show_json = {
                **(live_prop.show_json or {}),
                "replaced_with": f"{cand.provider} · {fmt}",
                "replaced_ref": file_ref(cand.provider, cand.provider_id),
            }
            await enqueue_scan(s)
        await listen.forget(f"lib:{snapshot_track.id}")
        if snapshot_track.ref:
            await listen.forget(snapshot_track.ref)
        bus.broadcast("tidy", {"kind": "answered"})
        log.info(
            "uncensor: auto-replaced track %s (%s — %s) with clean %s (%s)",
            snapshot_track.id, snapshot_track.artist, snapshot_track.title, cand.provider, fmt,
        )
        return True
    except TrackAlreadyFiled:
        log.info("uncensor: track %s changed concurrently during auto-replace", snapshot_track.id)
        return False


async def check_track_proposal(
    proposal_id: int,
    *,
    client: embedder.EmbedderClient,
    run_id: int | None = None,
) -> tuple[int, bool]:
    """Search and evaluate uncensored candidates for one open `censored_audio` proposal.

    Returns `(candidates_checked, replaced_automatically)`.
    """
    async with session_scope() as s:
        prop = await s.get(TidyProposal, proposal_id)
        if prop is None or prop.state != "open" or prop.kind != "censored_audio":
            return 0, False
        track = await s.get(Track, prop.subject_id)
        current_file = await main_of(s, prop.subject_id)
        if track is None or current_file is None:
            return 0, False
        if (prop.was_json or {}).get("file_uid") != current_file.uid:
            return 0, False
        trust_level = (await autopilot.trust(s)).of("censored_audio")
        if trust_level == "off":
            return 0, False
        actor_id = (await s.execute(select(User.id).where(User.is_admin).order_by(User.id).limit(1))).scalar_one_or_none()
        req = await vocal.prepare_vocal_request(s, track, current_file)
        _, ym_id = await lyrics_service._external_ids(s, track)
        already_refs = set((await s.execute(
            select(CandidateCheck.ref).where(CandidateCheck.track_id == track.id)
        )).scalars())
        current_path = library_abs(current_file.path)
        snapshot_track = Track(
            id=track.id, artist=track.artist, title=track.title, duration_s=track.duration_s,
            ref=track.ref, explicit=track.explicit,
        )
        snapshot_file = TrackFile(
            id=current_file.id, uid=current_file.uid, track_id=current_file.track_id, path=current_file.path,
            codec=current_file.codec, bitrate_kbps=current_file.bitrate_kbps,
            source=current_file.source, source_url=current_file.source_url, main=True,
        )

    if not current_path.is_file():
        return 0, False

    candidates = await _search_candidates(snapshot_track, snapshot_file, already_refs, yandex_id=ym_id)
    if not candidates:
        return 0, False

    staging_root = get_settings().staging_dir
    staging_root.mkdir(parents=True, exist_ok=True)
    checked = 0
    replaced = False
    clean_found: tuple[Candidate, probe.ProbeInfo, float | None] | None = None

    for cand in candidates:
        if host_guard.paused() or gpu_arbiter.ollama_preferred():
            break
        provider = svc.providers.get(cand.provider)
        if provider is None:
            continue
        with TemporaryDirectory(prefix="uncens-", dir=staging_root) as tmp_dir:
            try:
                dl_path = await provider.fetch(cand, Path(tmp_dir))
                info = await probe.probe(dl_path)
                if not info.duration_s:
                    raise probe.ProbeError("empty audio")
            except (*EXTERNAL_ERRORS, probe.ProbeError, OSError, TimeoutError, ValueError) as exc:
                async with session_scope() as s:
                    await _save_check(
                        s, track_id=snapshot_track.id, cand=cand, verdict="error",
                        detail=f"Не удалось скачать/прочитать ({type(exc).__name__})",
                    )
                checked += 1
                continue

            alike = await _likeness(current_path, dl_path)
            if alike is not None and alike < acoustic.ALIKE:
                async with session_scope() as s:
                    await _save_check(
                        s, track_id=snapshot_track.id, cand=cand, verdict="wrong_audio",
                        codec=info.codec, bitrate_kbps=info.bitrate_kbps, duration_s=round(info.duration_s),
                        likeness=alike, detail=f"Другой звук (сходство {round(alike * 100)}%)",
                    )
                checked += 1
                continue

            raw_bytes = await asyncio.to_thread(dl_path.read_bytes)
            res = await client.analyze_vocal_bytes(
                raw_bytes,
                suffix=dl_path.suffix or ".audio",
                lyrics_lines=req.lines,
                line_starts_ms=req.line_starts,
                language=req.lang_hint,
                watch_words=req.watch,
            )
            checked += 1
            whisper_texts = [str(x.get("text") or "") for x in vocal.words_to_lines(res.words)]
            bucket, sim = vocal_match.classify_match(req.lines, whisper_texts, vocal_ratio=float(res.vocal_ratio))
            if float(res.vocal_ratio) < vocal.VOCAL_INSTRUMENTAL_MAX or bucket == "wrong":
                async with session_scope() as s:
                    await _save_check(
                        s, track_id=snapshot_track.id, cand=cand, verdict="wrong_lyrics",
                        codec=info.codec, bitrate_kbps=info.bitrate_kbps, duration_s=round(info.duration_s),
                        likeness=alike,
                        detail=f"Другой текст или инструментал (сходство {round(sim * 100)}%)",
                    )
                continue

            if res.censor_hits:
                places = ", ".join(
                    f"{_clock(h.at_ms)} («{h.word}», {'бип' if h.kind == 'bleep' else 'тишина'})"
                    for h in res.censor_hits[:3]
                )
                async with session_scope() as s:
                    await _save_check(
                        s, track_id=snapshot_track.id, cand=cand, verdict="censored",
                        codec=info.codec, bitrate_kbps=info.bitrate_kbps, duration_s=round(info.duration_s),
                        likeness=alike, censor_count=len(res.censor_hits),
                        detail=f"Обнаружена цензура: {places}",
                    )
                continue

            # Clean candidate found!
            fmt = _fmt_quality(info.codec, info.bitrate_kbps)
            sim_note = f"звук {round(alike * 100)}%" if alike is not None else "текст подтверждён"
            clean_detail = f"Без цензуры · {sim_note} · {fmt}"
            async with session_scope() as s:
                await _save_check(
                    s, track_id=snapshot_track.id, cand=cand, verdict="clean",
                    codec=info.codec, bitrate_kbps=info.bitrate_kbps, duration_s=round(info.duration_s),
                    likeness=alike, censor_count=0, detail=clean_detail,
                )
            clean_found = (cand, info, alike)

            can_auto = (
                trust_level == "auto"
                and actor_id is not None
                and alike is not None
                and alike >= SAME_AUDIO
                and _bitrate_acceptable(snapshot_file, info.codec, info.bitrate_kbps)
            )
            if can_auto and actor_id is not None and alike is not None:
                replaced = await _apply_clean_replacement(
                    proposal_id=proposal_id,
                    actor_id=actor_id,
                    snapshot_track=snapshot_track,
                    snapshot_file=snapshot_file,
                    cand=cand,
                    dl_path=dl_path,
                    info=info,
                    alike=alike,
                    res=res,
                    run_id=run_id,
                )
                if replaced:
                    break
            # Do NOT break when `can_auto` is False: continue inspecting remaining candidates for an auto-eligible clean copy.

    # Update the open proposal with summary when not auto-replaced.
    if not replaced and checked > 0:
        async with session_scope() as s:
            live_prop = await s.get(TidyProposal, proposal_id)
            if live_prop is not None and live_prop.state == "open":
                total_checked = int(await s.scalar(
                    select(func.count(CandidateCheck.id)).where(CandidateCheck.track_id == snapshot_track.id)
                ) or 0)
                show = dict(live_prop.show_json or {})
                show["checked_count"] = total_checked
                if clean_found is not None:
                    c_cand, c_info, _ = clean_found
                    fmt = _fmt_quality(c_info.codec, c_info.bitrate_kbps)
                    show["clean_candidate"] = {
                        "ref": file_ref(c_cand.provider, c_cand.provider_id),
                        "provider": c_cand.provider,
                        "quality": fmt,
                    }
                    base_why = live_prop.why.split(" · проверено")[0].split(" · найдена")[0]
                    live_prop.why = f"{base_why} · найдена чистая версия ({c_cand.provider}, {fmt})"[:295]
                else:
                    base_why = live_prop.why.split(" · проверено")[0]
                    live_prop.why = f"{base_why} · проверено вариантов: {total_checked}, чистой пока нет"[:295]
                live_prop.show_json = show
        bus.broadcast("tidy", {"kind": "checked"})

    return checked, replaced


async def reconcile_cached_clean(
    limit: int = 10,
    *,
    client: embedder.EmbedderClient,
    run_id: int | None = None,
) -> int:
    """Reconcile open `censored_audio` proposals that already have a cached `clean` `CandidateCheck` with
    `likeness >= SAME_AUDIO` and codec-acceptable quality (e.g. Opus/AAC previously blocked by raw MP3 bitrate)."""
    async with session_scope() as s:
        if (await autopilot.trust(s)).of("censored_audio") != "auto":
            return 0
        actor_id = (await s.execute(select(User.id).where(User.is_admin).order_by(User.id).limit(1))).scalar_one_or_none()
        if actor_id is None:
            return 0
        rows = (await s.execute(
            select(TidyProposal.id, TidyProposal.was_json, Track, TrackFile, CandidateCheck)
            .join(Track, Track.id == TidyProposal.subject_id)
            .join(TrackFile, (TrackFile.track_id == Track.id) & TrackFile.main.is_(True))
            .join(CandidateCheck, CandidateCheck.track_id == Track.id)
            .where(
                TidyProposal.kind == "censored_audio",
                TidyProposal.state == "open",
                CandidateCheck.verdict == "clean",
                CandidateCheck.likeness >= SAME_AUDIO,
            )
            .order_by(CandidateCheck.likeness.desc(), CandidateCheck.id.desc())
        )).all()
        now_mono = time.monotonic()
        eligible: list[tuple[int, Track, TrackFile, CandidateCheck, vocal.VocalRequest]] = []
        seen_props: set[int] = set()
        for prop_id, was_json, track, cur_file, chk in rows:
            if prop_id in seen_props or len(eligible) >= limit:
                continue
            if (was_json or {}).get("file_uid") != cur_file.uid:
                continue
            skip_until = _reconcile_skip.get((int(track.id), chk.ref))
            if skip_until is not None and skip_until > now_mono:
                continue
            if not _bitrate_acceptable(cur_file, chk.codec, chk.bitrate_kbps):
                continue
            req = await vocal.prepare_vocal_request(s, track, cur_file)
            snap_track = Track(
                id=track.id, artist=track.artist, title=track.title,
                duration_s=track.duration_s, ref=track.ref, explicit=track.explicit,
            )
            snap_file = TrackFile(
                id=cur_file.id, uid=cur_file.uid, track_id=cur_file.track_id, path=cur_file.path,
                codec=cur_file.codec, bitrate_kbps=cur_file.bitrate_kbps,
                source=cur_file.source, source_url=cur_file.source_url, main=True,
            )
            snap_chk = CandidateCheck(
                id=chk.id, track_id=chk.track_id, ref=chk.ref, provider=chk.provider,
                title=chk.title, artist=chk.artist, duration_s=chk.duration_s,
                codec=chk.codec, bitrate_kbps=chk.bitrate_kbps, likeness=chk.likeness,
            )
            eligible.append((int(prop_id), snap_track, snap_file, snap_chk, req))
            seen_props.add(int(prop_id))

    if not eligible:
        return 0
    staging_root = get_settings().staging_dir
    staging_root.mkdir(parents=True, exist_ok=True)
    replaced = 0
    for prop_id, snap_track, snap_file, chk, req in eligible:
        skip_key = (snap_track.id, chk.ref)
        current_path = library_abs(snap_file.path)
        provider = svc.providers.get(chk.provider)
        if not current_path.is_file() or provider is None:
            _reconcile_skip[skip_key] = time.monotonic() + RECONCILE_SKIP_COOLDOWN_S
            continue
        # Resolve exact cached candidate by ref (`file:<provider>:<provider_id>`).
        prefix = f"file:{chk.provider}:"
        if not chk.ref.startswith(prefix):
            _reconcile_skip[skip_key] = time.monotonic() + RECONCILE_SKIP_COOLDOWN_S
            continue
        provider_id = chk.ref[len(prefix):]
        query = TrackQuery(artist=snap_track.artist, title=snap_track.title, duration_s=snap_track.duration_s, explicit=True)
        try:
            found = await provider.search(query, limit=10)
        except (*EXTERNAL_ERRORS, ValueError) as exc:
            log.debug("uncensor reconcile: %s search failed for %s: %r", chk.provider, snap_track.id, exc)
            _reconcile_skip[skip_key] = time.monotonic() + RECONCILE_SKIP_COOLDOWN_S
            continue
        cand = next((c for c in found if c.provider_id == provider_id), None)
        if cand is None:
            _reconcile_skip[skip_key] = time.monotonic() + RECONCILE_SKIP_COOLDOWN_S
            continue
        with TemporaryDirectory(prefix="uncens-rec-", dir=staging_root) as tmp_dir:
            try:
                dl_path = await provider.fetch(cand, Path(tmp_dir))
                info = await probe.probe(dl_path)
                if not info.duration_s:
                    _reconcile_skip[skip_key] = time.monotonic() + RECONCILE_SKIP_COOLDOWN_S
                    continue
            except (*EXTERNAL_ERRORS, probe.ProbeError, OSError, TimeoutError, ValueError) as exc:
                log.debug("uncensor reconcile: fetch/probe failed for %s (%s): %r", snap_track.id, chk.ref, exc)
                _reconcile_skip[skip_key] = time.monotonic() + RECONCILE_SKIP_COOLDOWN_S
                continue
            alike = await _likeness(current_path, dl_path)
            if alike is None or alike < SAME_AUDIO or not _bitrate_acceptable(snap_file, info.codec, info.bitrate_kbps):
                async with session_scope() as s:
                    if alike is not None and alike < SAME_AUDIO:
                        await s.execute(
                            update(CandidateCheck).where(CandidateCheck.id == chk.id)
                            .values(verdict="wrong_audio", likeness=alike)
                        )
                    else:
                        await s.execute(
                            update(CandidateCheck).where(CandidateCheck.id == chk.id)
                            .values(codec=info.codec, bitrate_kbps=info.bitrate_kbps)
                        )
                continue
            raw_bytes = await asyncio.to_thread(dl_path.read_bytes)
            res = await client.analyze_vocal_bytes(
                raw_bytes, suffix=dl_path.suffix or ".audio",
                lyrics_lines=req.lines, line_starts_ms=req.line_starts,
                language=req.lang_hint, watch_words=req.watch,
                expected_duration_ms=req.expected_duration_ms,
            )
            whisper_texts = [str(x.get("text") or "") for x in vocal.words_to_lines(res.words)]
            bucket, _sim = vocal_match.classify_match(req.lines, whisper_texts, vocal_ratio=float(res.vocal_ratio))
            if res.censor_hits or float(res.vocal_ratio) < vocal.VOCAL_INSTRUMENTAL_MAX or bucket == "wrong":
                new_verdict = "censored" if res.censor_hits else "wrong_lyrics"
                async with session_scope() as s:
                    await s.execute(
                        update(CandidateCheck).where(CandidateCheck.id == chk.id)
                        .values(verdict=new_verdict, censor_count=len(res.censor_hits))
                    )
                continue
            ok = await _apply_clean_replacement(
                proposal_id=prop_id, actor_id=actor_id, snapshot_track=snap_track,
                snapshot_file=snap_file, cand=cand, dl_path=dl_path, info=info,
                alike=alike, res=res, run_id=run_id,
            )
            if ok:
                replaced += 1
                _reconcile_skip.pop(skip_key, None)
            else:
                _reconcile_skip[skip_key] = time.monotonic() + RECONCILE_SKIP_COOLDOWN_S
    return replaced


async def process_batch(limit: int = MAX_TRACKS_PER_BATCH) -> int:
    """Reconcile already-cached clean candidates first, then process up to `limit` open `censored_audio` proposals."""
    if not embedder.configured() or host_guard.paused() or gpu_arbiter.ollama_preferred():
        return 0
    async with session_scope() as s:
        if (await autopilot.trust(s)).of("censored_audio") == "off":
            return 0
        # Pick open `censored_audio` proposals with fewest checked candidates so every track gets a fair pass.
        checked_sub = (
            select(CandidateCheck.track_id, func.count(CandidateCheck.id).label("cnt"))
            .group_by(CandidateCheck.track_id)
            .subquery()
        )
        rows = (await s.execute(
            select(TidyProposal.id)
            .outerjoin(checked_sub, checked_sub.c.track_id == TidyProposal.subject_id)
            .where(
                TidyProposal.kind == "censored_audio",
                TidyProposal.state == "open",
                func.coalesce(checked_sub.c.cnt, 0) < MAX_CANDIDATES_PER_TRACK,
            )
            .order_by(func.coalesce(checked_sub.c.cnt, 0).asc(), TidyProposal.id.desc())
            .limit(limit)
        )).scalars().all()

    total = 0
    async with embedder.EmbedderClient() as client:
        total += await reconcile_cached_clean(limit=max(limit * 2, 4), client=client)
        for pid in rows:
            if host_guard.paused() or gpu_arbiter.ollama_preferred():
                break
            n_checked, _ = await check_track_proposal(int(pid), client=client)
            total += n_checked
    return total


_wake_event: asyncio.Event | None = None


def wake() -> None:
    if _wake_event is not None:
        _wake_event.set()


def request_wake() -> None:
    """Wake the uncensor loop immediately (locally and in the worker process)."""
    wake()
    relay.send("uncensor_wake")


@relay.on("uncensor_wake")
def _on_uncensor_wake(_msg: dict[str, object]) -> None:
    wake()


host_guard.on_resume(wake)
gpu_arbiter.on_ollama_done(wake)


async def _sleep_or_wake(seconds: float) -> None:
    global _wake_event
    if _wake_event is None:
        _wake_event = asyncio.Event()
    _wake_event.clear()
    with contextlib.suppress(TimeoutError):
        await asyncio.wait_for(_wake_event.wait(), timeout=seconds)


async def loop() -> None:
    """Gentle background loop hunting for uncensored replacements for `censored_audio` tracks."""
    global _wake_event
    _wake_event = asyncio.Event()
    background_policy.register_wake(wake)
    await _sleep_or_wake(30)
    down_logged = False
    while True:
        pol = await background_policy.current()
        if not background_policy.is_active_now(pol):
            await _sleep_or_wake(min(300.0, background_policy.seconds_until_window(pol)))
            continue
        delay = 600
        try:
            if host_guard.paused() or gpu_arbiter.ollama_preferred():
                await _sleep_or_wake(30)
                continue
            n = await process_batch(limit=1)
            down_logged = False
            if n > 0 and not host_guard.paused():
                delay = 180 if activity.listening() else 60
            elif host_guard.paused():
                delay = 60
        except embedder.EmbedderDown as e:
            if not down_logged:
                log.info("uncensor: embedder unavailable (%s); will retry later", e)
                down_logged = True
            delay = 60 if host_guard.paused() else 300
        except (OSError, RuntimeError, ValueError, SQLAlchemyError):
            log.exception("uncensor loop failed")
            delay = 300
        await _sleep_or_wake(delay)
