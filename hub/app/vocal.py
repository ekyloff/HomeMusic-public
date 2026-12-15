"""Hub orchestration of GPU vocal intelligence (`embedder /vocal/analyze`).

Follows the strict synergy order:
1. Vocal presence (`vocal_ratio`): pure instrumentals without lyrics are marked `instrumental` («без слов»).
2. Missing lyrics with vocals: Whisper word-level transcript is saved as `LyricsVariant(source="whisper", kind="word")`.
3. Existing lyrics verification:
   - Low word match (`< 0.25`) -> offers a `wrong_lyrics` proposal in «Наведение порядка» (accepting switches to Whisper).
   - Good match (`>= 0.55`) -> upgrades `plain` lyrics to `word`-level karaoke (`LyricsVariant(source="aligned")`)
     or auto-calibrates `offset_ms` for drifted `synced` lyrics.
4. Audio censorship detection: muted/bleeped profanity windows on the isolated vocal stem -> offers `censored_audio`
   in «Наведение порядка» so the listener can replace the file via «Найти другой файл».
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import re
from dataclasses import dataclass
from datetime import timedelta

from sqlalchemy import exists, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app import activity, audit, background_policy, host_guard, relay, tags, vocal_queue
from app.ai import gpu_arbiter
from app.db import session_scope
from app.events import bus
from app.library import versions
from app.library.layout import library_abs
from app.lyrics import archive, parse, translate
from app.mixes import embedder
from app.models.base import utcnow
from app.models.library import SongTrack, Track, TrackAudioAnalysis, TrackFile
from app.models.lyrics import Lyrics, LyricsVariant
from app.models.tidy import TidyProposal
from app.tidy import audio_status, kind_common, kinds, vocal_match
from app.tidy.scan_subjects import albums_of, track_show, with_open_proposal

log = logging.getLogger(__name__)

VOCAL_INSTRUMENTAL_MAX = 0.04
MIN_WHISPER_WORDS = 20
WRONG_LYRICS_MAX_MATCH = 0.25
ALIGN_MIN_MATCH = 0.55
MANUAL_ALIGN_MIN_MATCH = 0.35
SYNCED_UPGRADE_MIN_MATCH = 0.65
OFFSET_MIN_APPLY_MS = 200
OFFSET_MAX_APPLY_MS = 30_000
TIMING_DRIFT_IQR_MS = 1200
TRUNCATED_MIN_DROPPED_LINES = 4
TRUNCATED_MIN_DROPPED_RATIO = 0.25
TRUNCATED_DURATION_TOL_S = 8.0
SINGLE_MUTE_MIN_CONFIDENCE = 0.85
REFRESH = timedelta(days=180)
_INTENTIONAL_CUT_RE = re.compile(
    r"\b(?:cut|short(?:\s+ver(?:sion)?)?|tv\s*size|tv\s*ver(?:sion)?|radio\s*edit|single\s*edit"
    r"|edit|snippet|preview|intro|outro|interlude|skit|demo|teaser|excerpt|abridged|sped\s*up|tiktok)\b"
    r"|(?:обрез\w*|коротк\w*|укороч\w*|интро|аутро|сниппет|отрывок|фрагмент|радио[\s-]*верси\w*)",
    re.I,
)


def is_intentional_cut(title: str, version: str | None = None, label: str | None = None) -> bool:
    """True when the track's title, version tag, or song-version label already marks it as a cut/short/edit."""
    return any(bool(part and _INTENTIONAL_CUT_RE.search(part)) for part in (title, version, label))


def matches_catalog_duration(track: Track) -> bool:
    """True when the track's actual file duration agrees with its catalog duration within `±8 s` (full-length)."""
    cat = track.catalog if isinstance(track.catalog, dict) else {}
    cat_dur = cat.get("duration_s")
    if isinstance(cat_dur, (int, float)) and cat_dur > 0 and track.duration_s and track.duration_s > 0:
        return abs(float(track.duration_s) - float(cat_dur)) <= TRUNCATED_DURATION_TOL_S
    return False


def _filter_censor_hits(hits: list[embedder.VocalCensorHit]) -> list[embedder.VocalCensorHit]:
    """Filter noisy single low-confidence mute dips while keeping all bleeps, multi-hit cuts, and crisp single mutes."""
    if not hits:
        return []
    if len(hits) >= 2 or any(h.kind == "bleep" for h in hits):
        return list(hits)
    return [h for h in hits if float(h.confidence) >= SINGLE_MUTE_MIN_CONFIDENCE]


def _trim_where(start_n: int, end_n: int) -> str:
    if start_n > 0 and end_n > 0:
        return "начало и конец"
    if start_n > 0:
        return "начало"
    return "конец"


def _trim_phrase(start_n: int, end_n: int) -> str:
    if start_n > 0 and end_n > 0:
        return "обрезаны начало и конец"
    if start_n > 0:
        return "обрезано начало"
    return "обрезан конец"


def words_to_lines(words: list[embedder.VocalWord]) -> list[dict[str, object]]:
    """Group Whisper word timestamps into readable karaoke lines (break on >= 1.2s pause or ~9 words)."""
    if not words:
        return []
    lines: list[dict[str, object]] = []
    buf: list[embedder.VocalWord] = []

    def flush() -> None:
        if not buf:
            return
        lines.append({
            "t": buf[0].start_ms,
            "text": " ".join(w.w for w in buf),
            "words": [
                {"t": w.start_ms, "end": w.end_ms, "text": f"{w.w} " if i < len(buf) - 1 else w.w}
                for i, w in enumerate(buf)
            ],
        })
        buf.clear()

    for w in words:
        if buf and (w.start_ms - buf[-1].end_ms >= 1200 or len(buf) >= 9):
            flush()
        buf.append(w)
    flush()
    return lines


def _clock(ms: int) -> str:
    sec = max(0, ms // 1000)
    return f"{sec // 60}:{sec % 60:02d}"


@dataclass(frozen=True)
class VocalRequest:
    track_id: int
    file_id: int
    file_uid: str
    file_path: str
    artist: str
    title: str
    has_lyrics: bool
    lines: list[str]
    line_starts: list[int] | None
    lhash: str | None
    lang_hint: str | None
    watch: list[str]
    expected_duration_ms: int | None = None
    censor_windows: list[dict[str, object]] | None = None


async def prepare_vocal_request(s: AsyncSession, track: Track, file: TrackFile) -> VocalRequest:
    """Gather track/lyrics inputs inside a short DB session before calling the remote embedder."""
    lyr = await s.get(Lyrics, track.id)
    has_lyrics = lyr is not None and lyr.kind != "none"
    lines = kind_common.text_lines(lyr) if has_lyrics else []
    line_starts = (
        [int(ln.get("t") or 0) for ln in (lyr.lines_json or [])]
        if has_lyrics and lyr is not None and lyr.kind in ("synced", "word") and lyr.lines_json
        else None
    )
    lhash = kind_common.text_hash(lyr) if has_lyrics else None
    langs = translate.languages("\n".join(lines)) if lines else []
    lang_hint = langs[0] if len(langs) == 1 else None
    watch = vocal_queue.extract_watch_words(lines)
    censor_windows = vocal_queue.extract_censor_windows(lyr, watch)
    cat = track.catalog if isinstance(track.catalog, dict) else {}
    cat_dur = cat.get("duration_s")
    expected_ms = round(float(cat_dur) * 1000) if isinstance(cat_dur, (int, float)) and cat_dur > 0 else None
    return VocalRequest(
        track_id=track.id,
        file_id=file.id,
        file_uid=file.uid,
        file_path=file.path,
        artist=track.artist,
        title=track.title,
        has_lyrics=has_lyrics,
        lines=lines,
        line_starts=line_starts,
        lhash=lhash,
        lang_hint=lang_hint,
        watch=watch,
        expected_duration_ms=expected_ms,
        censor_windows=censor_windows,
    )


async def _activate_aligned(
    s: AsyncSession,
    track: Track,
    lyr: Lyrics,
    res: embedder.VocalAnalysis,
    mratio: float,
    *,
    reason: str,
    diff: dict[str, object],
    extra_details: dict[str, object] | None = None,
) -> None:
    parent = await archive.selected(s, lyr)
    plain = parse.plain_of(res.aligned_lines, lyr.plain)
    details: dict[str, object] = {
        "match_ratio": round(mratio, 4),
        "from_kind": lyr.kind,
        "forced": bool(res.forced_aligned),
        **(extra_details or {}),
    }
    variant = await archive.keep(
        s, track.id, "aligned", "word", res.aligned_lines, plain,
        parent_id=parent.id if parent else None,
        details=details,
    )
    archive.activate(lyr, variant)
    lyr.offset_ms = 0
    audit.record(
        s, "track", track.id, category="lyrics", kind="lyrics.updated",
        diff=diff,
        meta={
            "source": "aligned",
            "kind": "word",
            "match_ratio": round(mratio, 2),
            "forced": bool(res.forced_aligned),
            **{k: v for k, v in (extra_details or {}).items() if v is not None},
        },
        reason=reason,
        actor_kind="ai",
        actor_label="Meta MMS Aligner" if res.forced_aligned else "BS-RoFormer + Whisper",
        ref_type="lyrics_variant",
        ref_id=variant.id,
    )


async def apply_vocal_result(
    s: AsyncSession,
    track: Track,
    file: TrackFile,
    req: VocalRequest,
    res: embedder.VocalAnalysis,
) -> TrackAudioAnalysis:
    """Persist `TrackAudioAnalysis` and apply safe automatic lyrics/tidy updates inside a short DB session."""
    lyr = await s.get(Lyrics, track.id)
    has_lyrics = lyr is not None and lyr.kind != "none"
    lhash = kind_common.text_hash(lyr) if has_lyrics else req.lhash
    now = utcnow()
    raw_transcript = words_to_lines(res.words)
    transcript_lines = [ln for ln in raw_transcript if not vocal_match.is_hallucination_line(str(ln.get("text") or ""))]
    filtered_hits = _filter_censor_hits(res.censor_hits)
    censor_dicts: list[dict[str, object]] = [
        {"at_ms": h.at_ms, "end_ms": h.end_ms, "word": h.word, "kind": h.kind, "confidence": float(h.confidence)}
        for h in filtered_hits
    ]
    stmt = insert(TrackAudioAnalysis).values(
        file_uid=file.uid,
        track_id=track.id,
        vocal_ratio=float(res.vocal_ratio),
        language=res.language,
        transcript_json=transcript_lines,
        lyrics_hash=lhash,
        lyrics_match_ratio=float(res.match_ratio) if res.match_ratio is not None else None,
        suggested_offset_ms=res.suggested_offset_ms,
        censor_hits_json=censor_dicts,
        checked_at=now,
    ).on_conflict_do_update(
        index_elements=[TrackAudioAnalysis.file_uid],
        set_={
            "vocal_ratio": float(res.vocal_ratio),
            "language": res.language,
            "transcript_json": transcript_lines,
            "lyrics_hash": lhash,
            "lyrics_match_ratio": float(res.match_ratio) if res.match_ratio is not None else None,
            "suggested_offset_ms": res.suggested_offset_ms,
            "censor_hits_json": censor_dicts,
            "checked_at": now,
        },
    )
    await s.execute(stmt)
    await s.flush()

    tags_dirty = False

    # 1. Pure instrumental with no lyrics -> mark instrumental («без слов», without pinning).
    if not has_lyrics and float(res.vocal_ratio) < VOCAL_INSTRUMENTAL_MAX and not res.words:
        if lyr is None:
            lyr = Lyrics(track_id=track.id, kind="none", source="instrumental", pinned=False, fetched_at=now)
            s.add(lyr)
            tags_dirty = True
        elif not lyr.pinned and lyr.source != "instrumental":
            lyr.kind = "none"
            lyr.source = "instrumental"
            lyr.fetched_at = now
            tags_dirty = True
        if tags_dirty:
            audit.record(
                s, "track", track.id, category="tags", kind="audio.analyzed",
                diff={"instrumental": [False, True]},
                meta={"vocal_ratio": round(float(res.vocal_ratio), 3)},
                reason="В записи не обнаружен вокал — трек помечен «без слов»",
                actor_kind="ai", actor_label="BS-RoFormer + Whisper",
            )

    # 2. Missing lyrics with clear vocals -> save & activate Whisper word-level transcript.
    elif not has_lyrics and len(res.words) >= MIN_WHISPER_WORDS and transcript_lines:
        if lyr is None or not lyr.pinned:
            plain = parse.plain_of(transcript_lines, None)
            variant = await archive.keep(
                s, track.id, "whisper", "word", transcript_lines, plain,
                details={"vocal_ratio": float(res.vocal_ratio)},
            )
            if lyr is None:
                lyr = Lyrics(track_id=track.id, kind="none", fetched_at=now)
                s.add(lyr)
                await s.flush()
            archive.activate(lyr, variant)
            tags_dirty = True
            audit.record(
                s, "track", track.id, category="lyrics", kind="lyrics.updated",
                diff={"lyrics_kind": ["none", "word"]},
                meta={"source": "whisper", "kind": "word", "words": len(res.words), "language": res.language},
                reason="Текст распознан по вокальной дорожке",
                actor_kind="ai", actor_label="BS-RoFormer + Whisper",
                ref_type="lyrics_variant", ref_id=variant.id,
            )

    # 3. Existing lyrics verified against vocals.
    elif has_lyrics and lyr is not None:
        mratio = float(res.match_ratio) if res.match_ratio is not None else None
        is_manual = lyr.source == archive.MANUAL_SOURCE
        min_match = MANUAL_ALIGN_MIN_MATCH if is_manual else ALIGN_MIN_MATCH
        if mratio is not None and mratio >= min_match:
            if (not lyr.pinned or is_manual) and lyr.source not in ("aligned", "whisper"):
                iqr = res.offset_iqr_ms
                off = res.suggested_offset_ms
                non_uniform = iqr is not None and iqr >= TIMING_DRIFT_IQR_MS
                huge_shift = off is not None and abs(off) > OFFSET_MAX_APPLY_MS
                broken_timing = non_uniform or huge_shift
                can_upgrade = bool(res.aligned_lines) and (res.forced_aligned or mratio >= SYNCED_UPGRADE_MIN_MATCH)
                pct = round(mratio * 100)

                # 3.0 Cut/shortened version -> trim lyrics ONLY when file is genuinely shorter than catalog duration.
                full_length = matches_catalog_duration(track)
                if res.trimmed and res.aligned_lines and not full_length:
                    where = _trim_where(res.trimmed_start_lines, res.trimmed_end_lines)
                    diff_key = "lyrics_source" if lyr.kind == "word" else "lyrics_kind"
                    diff_was = lyr.source if lyr.kind == "word" else lyr.kind
                    diff_to = "aligned" if lyr.kind == "word" else "word"
                    await _activate_aligned(
                        s, track, lyr, res, mratio,
                        diff={diff_key: [diff_was, diff_to]},
                        reason=(
                            f"Обнаружена обрезанная версия ({where}): оставлено {res.kept_lines} из "
                            f"{res.total_lines} строк и синхронизировано по словам (совпадение {pct}%)"
                        ),
                        extra_details={
                            "trimmed": True,
                            "kept_lines": res.kept_lines,
                            "total_lines": res.total_lines,
                            "trimmed_start_lines": res.trimmed_start_lines,
                            "trimmed_end_lines": res.trimmed_end_lines,
                        },
                    )
                # Never overwrite full-length lyrics with trimmed alignment lines if embedder returned `res.trimmed=True`.
                elif res.trimmed and full_length:
                    pass
                # 3a. Plain text (no timings) -> word-level karaoke (`aligned`).
                elif lyr.kind == "plain" and res.aligned_lines:
                    await _activate_aligned(
                        s, track, lyr, res, mratio,
                        diff={"lyrics_kind": ["plain", "word"]},
                        reason=f"Обычный текст синхронизирован по словам (совпадение {pct}%)",
                    )
                # 3b. Line-only synced lyrics -> upgrade to word-level karaoke (and fix any broken timings).
                elif lyr.kind == "synced" and res.aligned_lines and (broken_timing or can_upgrade):
                    why = (
                        f"Пересинхронизированы сбитые тайминги и добавлено пословное караоке "
                        f"(разброс {round((iqr or 0) / 1000, 1)} с, совпадение {pct}%)"
                        if non_uniform
                        else f"Пересинхронизированы сбитые тайминги (сдвиг {round((off or 0) / 1000, 1):+.1f} с, совпадение {pct}%)"
                        if huge_shift
                        else f"Построчный текст синхронизирован по словам (совпадение {pct}%)"
                    )
                    await _activate_aligned(
                        s, track, lyr, res, mratio,
                        diff={"lyrics_kind": ["synced", "word"]},
                        reason=why,
                        extra_details={"offset_iqr_ms": iqr, "realigned": broken_timing},
                    )
                # 3c. Word-level karaoke from a service with broken/drifting timings -> re-align on vocal stem.
                elif lyr.kind == "word" and broken_timing and can_upgrade:
                    why = (
                        f"Пересинхронизированы сбитые пословные тайминги "
                        f"(разброс {round((iqr or 0) / 1000, 1)} с, совпадение {pct}%)"
                        if non_uniform
                        else f"Пересинхронизированы сбитые пословные тайминги "
                        f"(сдвиг {round((off or 0) / 1000, 1):+.1f} с, совпадение {pct}%)"
                    )
                    await _activate_aligned(
                        s, track, lyr, res, mratio,
                        diff={"lyrics_source": [lyr.source, "aligned"]},
                        reason=why,
                        extra_details={"offset_iqr_ms": iqr, "realigned": True},
                    )
                # 3d. Constant uniform shift on synced or word lyrics -> auto-calibrate offset_ms.
                elif (
                    lyr.kind in ("synced", "word")
                    and not broken_timing
                    and lyr.offset_ms == 0
                    and off is not None
                    and OFFSET_MIN_APPLY_MS <= abs(off) <= OFFSET_MAX_APPLY_MS
                ):
                    lyr.offset_ms = off
                    audit.record(
                        s, "track", track.id, category="lyrics", kind="lyrics.offset",
                        diff={"offset_ms": [0, off]},
                        meta={"lyrics_kind": lyr.kind, "offset_iqr_ms": iqr},
                        reason=f"Автокалибровка сдвига караоке на {off:+d} мс",
                        actor_kind="ai",
                        actor_label="Meta MMS Aligner" if res.forced_aligned else "BS-RoFormer + Whisper",
                    )

        # 3c. Lyrics clearly disagree with the vocal track -> two-stage check (Stage 1 math; grey zone handled by LLM in Tidy).
        elif not is_manual:
            whisper_texts = [str(x.get("text") or "") for x in transcript_lines]
            bucket, sim_score = vocal_match.classify_match(req.lines, whisper_texts, vocal_ratio=float(res.vocal_ratio))
            if (
                bucket == "wrong"
                and float(res.vocal_ratio) >= 0.08
                and transcript_lines
            ):
                busy_wrong = await with_open_proposal(s, kind="wrong_lyrics", track_ids={track.id})
                if ("track", track.id) not in busy_wrong:
                    plain_w = parse.plain_of(transcript_lines, None)
                    w_variant = await archive.keep(
                        s, track.id, "whisper", "word", transcript_lines, plain_w,
                        details={"vocal_ratio": float(res.vocal_ratio)},
                    )
                    albums = await albums_of(s, [track])
                    pct = round(sim_score * 100)
                    await kinds.offer(
                        s,
                        kind="wrong_lyrics",
                        subject_type="track",
                        subject_id=track.id,
                        was={"hash": lhash, "variant_id": lyr.variant_id},
                        to={"variant_id": w_variant.id},
                        show={
                            **track_show(track, albums),
                            "match_ratio": sim_score,
                            "whisper_preview": "\n".join(whisper_texts[:4]),
                        },
                        by="rule",
                        sure=False,
                        why=f"Текст не совпадает с голосом в записи (сходство {pct}%) — можно заменить на расшифровку по аудио",
                    )

    # 4. Audio censorship detected on isolated vocal stem -> offer `censored_audio` in Tidy.
    if censor_dicts:
        busy_cens = await with_open_proposal(s, kind="censored_audio", track_ids={track.id})
        if ("track", track.id) not in busy_cens:
            albums = await albums_of(s, [track])
            places = ", ".join(
                f"{_clock(h.at_ms)} («{h.word}», {'бип' if h.kind == 'bleep' else 'тишина'})"
                for h in filtered_hits[:4]
            )
            created_cens = await kinds.offer(
                s,
                kind="censored_audio",
                subject_type="track",
                subject_id=track.id,
                was={"file_uid": file.uid},
                to={"action": "replace"},
                show={
                    **track_show(track, albums),
                    "file_uid": file.uid,
                    "hits": censor_dicts[:8],
                    "places": places,
                },
                by="rule",
                sure=False,
                why=f"В вокальной дорожке обнаружена цензура: {places}",
            )
            if created_cens:
                relay.send("uncensor_wake")

    # 5. Significant cut on a track NOT labeled as a cut/edit/short version -> offer `truncated_audio` in Tidy.
    dropped_lines = max(0, res.total_lines - res.kept_lines)
    if (
        res.trimmed
        and not matches_catalog_duration(track)
        and res.total_lines >= 6
        and dropped_lines >= TRUNCATED_MIN_DROPPED_LINES
        and (dropped_lines / res.total_lines) >= TRUNCATED_MIN_DROPPED_RATIO
    ):
        song_label = await versions.label_of(s, track.id)
        if not is_intentional_cut(track.title, track.version, song_label):
            busy_trunc = await with_open_proposal(s, kind="truncated_audio", track_ids={track.id})
            if ("track", track.id) not in busy_trunc:
                albums = await albums_of(s, [track])
                phrase = _trim_phrase(res.trimmed_start_lines, res.trimmed_end_lines)
                await kinds.offer(
                    s,
                    kind="truncated_audio",
                    subject_type="track",
                    subject_id=track.id,
                    was={"file_uid": file.uid},
                    to={"action": "replace"},
                    show={
                        **track_show(track, albums),
                        "file_uid": file.uid,
                        "kept_lines": res.kept_lines,
                        "total_lines": res.total_lines,
                        "trimmed_start_lines": res.trimmed_start_lines,
                        "trimmed_end_lines": res.trimmed_end_lines,
                    },
                    by="rule",
                    sure=False,
                    why=(
                        f"В аудио звучит только часть текста ({res.kept_lines} из {res.total_lines} строк — "
                        f"{phrase}). Если это не укороченная версия, можно найти полный файл"
                    ),
                )

    if tags_dirty:
        await s.flush()
        await tags.sync(s, [track.id])
    row = await s.get(TrackAudioAnalysis, file.uid)
    assert row is not None
    return row


async def repair_falsely_trimmed_karaoke(s: AsyncSession) -> tuple[int, int]:
    """Safely restore full parent lyrics on full-length tracks whose karaoke was falsely truncated by chorus jumps,
    and drop stale `truncated_audio` proposals on tracks whose duration matches the catalog (`±8 s`).

    Returns `(repaired_lyrics_count, dropped_truncated_proposals)`.
    """
    repaired = 0
    rows = (await s.execute(
        select(Lyrics, LyricsVariant, Track)
        .join(LyricsVariant, LyricsVariant.id == Lyrics.variant_id)
        .join(Track, Track.id == Lyrics.track_id)
        .where(
            LyricsVariant.details["trimmed"].as_boolean().is_(True),
            LyricsVariant.parent_id.is_not(None),
            Lyrics.pinned.is_(False),
        )
    )).all()
    candidates = [(lyr, variant, track) for lyr, variant, track in rows if matches_catalog_duration(track)]
    if candidates:
        cand_tids = list({track.id for _, _, track in candidates})
        parent_ids = list({variant.parent_id for _, variant, _ in candidates if variant.parent_id is not None})
        labels: dict[int, str | None] = {}
        for start in range(0, len(cand_tids), 500):
            labels.update((await s.execute(select(SongTrack.track_id, SongTrack.label).where(SongTrack.track_id.in_(cand_tids[start : start + 500])))).all())
        parents: dict[int, LyricsVariant] = {}
        for start in range(0, len(parent_ids), 500):
            for pv in await s.scalars(select(LyricsVariant).where(LyricsVariant.id.in_(parent_ids[start : start + 500]))):
                parents[pv.id] = pv
        for lyr, variant, track in candidates:
            if is_intentional_cut(track.title, track.version, labels.get(track.id)):
                continue
            parent = parents.get(variant.parent_id) if variant.parent_id is not None else None
            if parent is None or parent.track_id != track.id:
                continue
            archive.activate(lyr, parent)
            audit.record(
                s, "track", track.id, category="lyrics", kind="lyrics.repaired",
                diff={"variant_id": [variant.id, parent.id]}, meta={"repaired_from_trimmed": True, "duration_s": track.duration_s},
                reason="Восстановлен полный текст караоке (ошибочная обрезка на полноразмерном треке)",
                actor_kind="rule", actor_label="Правило · Наведение порядка", ref_type="lyrics_variant", ref_id=parent.id,
            )
            repaired += 1
    dropped = 0
    trunc_rows = (await s.execute(
        select(TidyProposal, Track).join(Track, Track.id == TidyProposal.subject_id)
        .where(TidyProposal.kind == "truncated_audio", TidyProposal.state == "open")
    )).all()
    for prop, track in trunc_rows:
        if matches_catalog_duration(track):
            await s.delete(prop)
            dropped += 1
    if repaired or dropped:
        await s.flush()
    return repaired, dropped


async def analyze_track_file(s: AsyncSession, track: Track, file: TrackFile,
                             *, client: embedder.EmbedderClient) -> TrackAudioAnalysis:
    """Run `/vocal/analyze` for `file`, persist `TrackAudioAnalysis`, and apply safe automatic improvements."""
    req = await prepare_vocal_request(s, track, file)
    res = await client.analyze_vocal(
        req.file_path,
        lyrics_lines=req.lines,
        line_starts_ms=req.line_starts,
        language=req.lang_hint,
        watch_words=req.watch,
        expected_duration_ms=req.expected_duration_ms,
    )
    return await apply_vocal_result(s, track, file, req, res)


async def _mark_missing_file(s: AsyncSession, track_id: int, file_uid: str) -> None:
    """Record a checked sentinel row for a TrackFile missing on disk so it stops blocking the vocal queue."""
    now = utcnow()
    stmt = insert(TrackAudioAnalysis).values(
        file_uid=file_uid,
        track_id=track_id,
        vocal_ratio=None,
        transcript_json=[],
        censor_hits_json=[],
        checked_at=now,
    ).on_conflict_do_update(
        index_elements=[TrackAudioAnalysis.file_uid],
        set_={
            "vocal_ratio": None,
            "transcript_json": [],
            "censor_hits_json": [],
            "checked_at": now,
        },
    )
    await s.execute(stmt)


async def process_batch(limit: int = 16) -> int:
    """Run GPU vocal analysis on up to `limit` due library tracks (plain & explicit first, then others)."""
    if not embedder.configured() or host_guard.paused() or gpu_arbiter.ollama_preferred():
        return 0
    now = utcnow()
    stale = now - REFRESH
    already = exists(
        select(TrackAudioAnalysis.file_uid).where(
            TrackAudioAnalysis.file_uid == TrackFile.uid,
            TrackAudioAnalysis.checked_at > stale,
        )
    )
    async with session_scope() as s:
        rows = (await s.execute(
            select(Track.id, TrackFile.id)
            .join(TrackFile, (TrackFile.track_id == Track.id) & TrackFile.main.is_(True))
            .outerjoin(Lyrics, Lyrics.track_id == Track.id)
            .where(~already)
            .order_by(*vocal_queue.queue_order())
            .limit(limit)
        )).all()
    if not rows:
        return 0

    reqs: list[VocalRequest] = []
    skipped = 0
    async with session_scope() as s:
        for track_id, file_id in rows:
            track = await s.get(Track, track_id)
            file = await s.get(TrackFile, file_id)
            if track is None or file is None or not file.main:
                continue
            if not await asyncio.to_thread(library_abs(file.path).is_file):
                log.info("vocal: skipping missing file %s (track %s)", file.path, track.id)
                await _mark_missing_file(s, track.id, file.uid)
                skipped += 1
                continue
            reqs.append(await prepare_vocal_request(s, track, file))
    if not reqs:
        return skipped

    done = 0
    async with embedder.EmbedderClient() as client:
        for req in reqs:
            if host_guard.paused() or gpu_arbiter.ollama_preferred():
                break
            await audio_status.set_live("working", artist=req.artist, title=req.title)
            try:
                res = await client.analyze_vocal(
                    req.file_path,
                    lyrics_lines=req.lines,
                    line_starts_ms=req.line_starts,
                    language=req.lang_hint,
                    watch_words=req.watch,
                    expected_duration_ms=req.expected_duration_ms,
                    censor_windows=req.censor_windows,
                )
            except embedder.EmbedderDown as e:
                if e.status_code == 404:
                    log.info(
                        "vocal: embedder reported missing file %s (track %s), skipping",
                        req.file_path, req.track_id,
                    )
                    async with session_scope() as s:
                        await _mark_missing_file(s, req.track_id, req.file_uid)
                    skipped += 1
                    continue
                raise
            async with session_scope() as s:
                track = await s.get(Track, req.track_id)
                file = await s.get(TrackFile, req.file_id)
                if track is None or file is None or not file.main or file.uid != req.file_uid:
                    continue
                await apply_vocal_result(s, track, file, req, res)
                done += 1
    if host_guard.paused():
        await audio_status.set_live("paused_gpu", note="ПК занят — анализ вокала на паузе")
    else:
        await audio_status.set_live("idle")
    if done:
        bus.broadcast("tidy", {"kind": "checked"})
    return done + skipped


_wake_event: asyncio.Event | None = None


def wake() -> None:
    if _wake_event is not None:
        _wake_event.set()


host_guard.on_resume(wake)
gpu_arbiter.on_ollama_done(wake)


def request_wake() -> None:
    """Wake the vocal loop now (locally and in the worker process) — e.g. after manual lyrics were saved."""
    wake()
    relay.send("vocal_wake")


@relay.on("vocal_wake")
def _on_vocal_wake(_msg: dict[str, object]) -> None:
    wake()


async def _sleep_or_wake(seconds: float) -> None:
    global _wake_event
    if _wake_event is None:
        _wake_event = asyncio.Event()
    _wake_event.clear()
    with contextlib.suppress(TimeoutError):
        await asyncio.wait_for(_wake_event.wait(), timeout=seconds)


async def loop() -> None:
    """Background loop running GPU vocal intelligence while embedder is available."""
    global _wake_event
    _wake_event = asyncio.Event()
    background_policy.register_wake(wake)
    await _sleep_or_wake(20)
    down_logged = False
    while True:
        pol = await background_policy.current()
        if not background_policy.is_active_now(pol):
            await audio_status.set_live("idle", note=background_policy.pause_note(pol))
            await _sleep_or_wake(min(300.0, background_policy.seconds_until_window(pol)))
            continue
        delay = 600
        try:
            if host_guard.paused():
                await audio_status.set_live("paused_gpu", note="ПК занят — анализ вокала на паузе")
                await _sleep_or_wake(60)
                continue
            if gpu_arbiter.ollama_preferred():
                await audio_status.set_live("paused_gpu", note="Идёт «Наведение порядка» — анализ вокала ждёт GPU")
                await _sleep_or_wake(30)
                continue
            n = await process_batch(limit=8)
            down_logged = False
            if n > 0 and not host_guard.paused() and not gpu_arbiter.ollama_preferred():
                delay = 20 if activity.listening() else 8
            elif host_guard.paused() or gpu_arbiter.ollama_preferred():
                delay = 30
        except embedder.EmbedderDown as e:
            msg = str(e)
            if any(k in msg for k in ("yielding", "GPU", "waiting for the card", "paused by host")):
                await audio_status.set_live(
                    "paused_gpu",
                    note="ПК или видеокарта заняты — модели выгружены, анализ продолжится автоматически",
                )
            else:
                await audio_status.set_live("idle", note="Аудио-сервис временно недоступен")
            if not down_logged:
                log.info("vocal: embedder unavailable (%s); will retry later", e)
                down_logged = True
            delay = 60 if host_guard.paused() else 300
        except (OSError, RuntimeError, ValueError, SQLAlchemyError):
            log.exception("vocal loop failed")
            await audio_status.set_live("idle")
            delay = 300
        await _sleep_or_wake(delay)
