"""Lyrics of the tracks the Hub knows, kept in its database so they open at once and without the internet.

A text belongs to a track, not to a file: a song of the catalog that only plays (a wave, a friend's pick, a search
result) has its text as a downloaded one does — the Hub makes the track of the catalog's record when its text is
first asked for (`track_for`).

A track's row (`models.Lyrics`) holds what was found — or that nothing was (`kind` "none"), looked for again after
`retry_days`. The sources are asked in the order of the settings (`app_settings["lyrics"]`, the admin's page); a
text chosen by hand (`pinned`) is never replaced by the background search. Job `lyrics_scan` fills the rows of the
tracks that have none: after every library scan (new music) and when the admin asks for the whole library.
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import delete, func, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app import audit, checks, tags
from app.catalog import track_records
from app.catalog.models import split_ref
from app.db import session_scope
from app.errors import EXTERNAL_ERRORS
from app.jobs.queue import RetryLater, enqueue, handler
from app.library import catalog_tracks
from app.library.files import main_of
from app.library.tracks import dz_id
from app.library.versions import label_of
from app.lyrics import archive, clean, judge, parse, providers, similarity, uncensor
from app.lyrics.providers import ORDER, TITLES, Found, Query
from app.matching.search_keys import normalize_lyrics_search
from app.models.base import utcnow
from app.models.library import Track, TrackAudioAnalysis, TrackCatalogRef, TrackFile, TrackLink
from app.models.lyrics import Lyrics, LyricsReadStatus, LyricsSourceRead, LyricsVariant, LyricTiming
from app.models.system import AppSetting, Job
from app.tidy.recheck import request as check_recordings

log = logging.getLogger(__name__)

SETTINGS_KEY = "lyrics"
SCAN_BATCH = 25
SCAN_PAUSE_S = 0.4  # between tracks: the sources are free services, not to be hammered
# The scan is the last of the background work (below a transfer, `queue.PRIORITY_IMPORT`): the words of a track wait
# for the track. A transfer brings hundreds of tracks with no words yet — a scan that went before it would hold the
# background workers for as long as it reads them all, and the transfer would stand still
SCAN_PRIORITY = -20
SCAN_WAIT_S = 30  # a scan met by another one running looks again after this
DEFAULT_RETRY_DAYS = 7
SOURCE_LIFETIME = timedelta(days=7)
EMPTY_LIFETIME = timedelta(hours=12)
FAILED_LIFETIME = timedelta(minutes=5)


# --- settings -----------------------------------------------------------------------------------------


def _clean(value: dict[str, Any] | None) -> dict[str, Any]:
    v = value or {}
    seen: set[str] = set()
    sources = []
    for s in v.get("sources") or []:
        sid = s.get("id") if isinstance(s, dict) else None
        if sid in TITLES and sid not in seen:
            seen.add(sid)
            sources.append({"id": sid, "on": bool(s.get("on", True))})
    sources += [{"id": sid, "on": True} for sid in ORDER if sid not in seen]  # a source added by an update
    retry = v.get("retry_days", DEFAULT_RETRY_DAYS)
    return {
        "sources": sources,
        "retry_days": retry if retry in (0, 7, 30) else DEFAULT_RETRY_DAYS,
        "on_add": bool(v.get("on_add", True)),
        "auto_v2": bool(v.get("auto_v2", False)),
    }


async def get_settings_row(s: AsyncSession) -> dict[str, Any]:
    row = await s.get(AppSetting, SETTINGS_KEY)
    return _clean(row.value_json if row else None)


async def save_settings(s: AsyncSession, value: dict[str, Any]) -> dict[str, Any]:
    row = await s.get(AppSetting, SETTINGS_KEY)
    prev = row.value_json if (row is not None and isinstance(row.value_json, dict)) else {}
    merged = {**prev, **{k: v for k, v in value.items() if v is not None}}
    clean_val = _clean(merged)
    if row is None:
        s.add(AppSetting(key=SETTINGS_KEY, value_json=clean_val))
    else:
        row.value_json = clean_val
    return clean_val


def enabled(settings: dict[str, Any]) -> list[str]:
    return [x["id"] for x in settings["sources"] if x["on"]]


# --- finding ------------------------------------------------------------------------------------------


async def _external_ids(s: AsyncSession, track: Track) -> tuple[str | None, str | None]:
    """Resolve confirmed Spotify and Yandex track IDs from `Track.ref`, `TrackCatalogRef`, and `TrackLink`."""
    sp_id: str | None = None
    ym_id: str | None = None

    def take_ref(ref: str | None) -> None:
        nonlocal sp_id, ym_id
        if not ref:
            return
        src, ident = split_ref(ref)
        if src == "sp" and not sp_id:
            sp_id = ident
        elif src == "ym" and not ym_id:
            ym_id = ident

    take_ref(track.ref)
    if not sp_id or not ym_id:
        refs = await s.scalars(select(TrackCatalogRef.ref).where(TrackCatalogRef.track_id == track.id))
        for r in refs:
            take_ref(r)
    if not sp_id or not ym_id:
        links = (await s.execute(
            select(TrackLink.service, TrackLink.external_id)
            .where(TrackLink.track_id == track.id, TrackLink.service.in_(("spotify", "yandex")))
        )).all()
        for svc, ext_id in links:
            if svc == "spotify" and not sp_id and ext_id:
                sp_id = ext_id
            elif svc == "yandex" and not ym_id and ext_id:
                ym_id = ext_id
    return sp_id, ym_id


async def query_of(s: AsyncSession, track: Track, album: str | None = None) -> Query:
    main = track.artist.split(",")[0].strip() or track.artist
    sp_id, ym_id = await _external_ids(s, track)
    return Query(artist=main, title=track.title, album=album, duration_s=track.duration_s,
                 isrc=track.isrc, version=await label_of(s, track.id) or track.version, explicit=track.explicit,
                 spotify_id=sp_id, yandex_id=ym_id)


async def track_of(s: AsyncSession, *, nd_song_id: str | None = None, ref: str | None = None) -> Track | None:
    """The library track a page names by its Navidrome song or its catalog ref."""
    if nd_song_id:
        t = (await s.execute(
            select(Track)
            .join(TrackFile, (TrackFile.track_id == Track.id) & TrackFile.main)
            .where(TrackFile.nd_song_id == nd_song_id)
            .limit(1)
        )).scalar_one_or_none()
        if t is not None:
            return t
    if ref:
        src, id_ = split_ref(ref)
        if src == "lib" and id_.isdigit():
            return await s.get(Track, int(id_))
        return (await s.execute(select(Track).where(Track.ref == ref))).scalar_one_or_none()
    return None


async def track_for(s: AsyncSession, *, nd_song_id: str | None = None, ref: str | None = None,
                    user_id: int | None = None) -> Track | None:
    """The track whose text a page asks for: the one the Hub knows, or — for a song of the catalog it has not met
    yet — the track made of the catalog's record now. None: nothing says what the song is."""
    track = await track_of(s, nd_song_id=nd_song_id, ref=ref)
    if track is not None or not ref:
        return track
    c = await track_records.catalog_track(ref)
    return await catalog_tracks.of_catalog(s, c, user_id=user_id) if c is not None else None


async def find(s: AsyncSession, track: Track, sources: list[str], *, refresh: bool = False) -> tuple[LyricsVariant | None, bool]:
    """The best text the sources have. The kind matters more than the source: a text timed by the word beats one
    timed by the line, and that beats a plain one — timings are what the player is for. Of two of a kind the
    earlier source wins. So the sources are asked in order until one has the words timed; what the earlier ones
    gave is kept to fall back on."""
    q = await query_of(s, track)
    best: LyricsVariant | None = None
    instrumental = False
    for source in sources:
        if best is not None and RANK[AT_BEST.get(source, "word")] <= RANK[best.kind]:
            continue  # it has nothing better than what is in hand: not asked
        read = await read_source(s, track, q, source, refresh=refresh)
        variant = read.variant
        if variant is None:
            instrumental |= read.status == "instrumental"
            continue
        if variant.kind == "word":
            return variant, False
        if best is None or RANK[variant.kind] > RANK[best.kind]:
            best = variant
    return best, instrumental


RANK = {"plain": 1, "synced": 2, "word": 3}
AT_BEST = {
    "fkcensor": "synced",
    "yandex": "synced",
    "spotify": "synced",
    "qqmusic": "synced",
    "genius": "plain",
    "ovh": "plain",
}  # the best kind of text a source ever has, where that is not «timed by the word»


async def _probe_multi_v2(
    s: AsyncSession,
    track: Track,
    sources: list[str],
    *,
    refresh: bool = False,
) -> bool:
    """Walk enabled sources in priority order until at least 3 real texts (including >= 1 uncensored) are collected."""
    q = await query_of(s, track)
    instrumental = False
    found_variants: list[LyricsVariant] = []
    has_uncensored = False
    asked: set[str] = set()

    for src in sources:
        if len(found_variants) >= 3 and has_uncensored:
            break
        asked.add(src)
        rd = await read_source(s, track, q, src, refresh=refresh)
        if rd.variant is None:
            instrumental |= rd.status == "instrumental"
            continue
        found_variants.append(rd.variant)
        v_lines = (
            [str(x.get("text") or "") for x in rd.variant.lines_json if isinstance(x, dict)]
            if isinstance(rd.variant.lines_json, list) and rd.variant.lines_json
            else (rd.variant.plain or "").splitlines()
        )
        if v_lines and not uncensor.has_censor_masks(v_lines):
            has_uncensored = True

    # If all collected timed sources carried `****` censor masks, explicitly probe an uncensored text source
    if found_variants and not has_uncensored:
        for clean_src in ("genius", "fkcensor", "lrclib", "ovh"):
            if clean_src in sources and clean_src not in asked:
                rd = await read_source(s, track, q, clean_src, refresh=refresh)
                if rd.variant is not None:
                    v_lines = (
                        [str(x.get("text") or "") for x in rd.variant.lines_json if isinstance(x, dict)]
                        if isinstance(rd.variant.lines_json, list) and rd.variant.lines_json
                        else (rd.variant.plain or "").splitlines()
                    )
                    if v_lines and not uncensor.has_censor_masks(v_lines):
                        break
    return instrumental and not found_variants


INSTRUMENTAL = "instrumental"  # `Lyrics.source` of a track a source called an instrumental


async def _upgrade_existing_row_v2(
    s: AsyncSession,
    track: Track,
    row: Lyrics,
    settings: dict[str, Any],
    *,
    allow_network: bool = True,
) -> Lyrics:
    """Upgrade a legacy unpinned `v1` lyrics row (`row.text_id is None`) through the `v2` clean/uncensor/Vocal Judge
    conveyor. Probes external sources only when the stored text still carries censor masks, mismatches vocals, or
    lacks timings altogether."""
    prev_kind = row.kind
    prev_source = row.source
    prev_offset = row.offset_ms
    main_file = await main_of(s, track.id)
    file_uid = main_file.uid if main_file else None
    sel = await judge.judge_track(s, track.id, file_uid=file_uid)

    needs_probe = allow_network and (
        sel.text is None
        or sel.text.has_censor_masks
        or sel.kind == "plain"
        or (sel.vocal_match is not None and sel.vocal_match < 0.45)
    )
    if needs_probe:
        await _probe_multi_v2(s, track, enabled(settings), refresh=False)
        sel = await judge.judge_track(s, track.id, file_uid=file_uid)

    if sel.kind == "none":
        return row

    keep_manual_offset = (
        prev_offset != 0
        and sel.offset_ms == 0
        and (sel.timing is None or sel.timing.anchored_lines == 0)
        and prev_source == sel.source
    )
    variant = await judge.apply_selection_to_row(s, row, sel)
    if keep_manual_offset:
        row.offset_ms = prev_offset
    await s.flush()
    await similarity.sync_signatures(s, {track.id})
    if variant is not None and (prev_kind != row.kind or prev_source != row.source):
        audit.record(
            s, "track", track.id, category="lyrics", kind="lyrics.updated",
            diff={"lyrics_kind": [prev_kind, row.kind]},
            meta={"source": row.source, "kind": row.kind, "auto_v2": True},
            reason=sel.reason,
            actor_kind="system", actor_label="Vocal Judge v2",
            ref_type="lyrics_variant", ref_id=variant.id,
        )
    return row


async def ensure(s: AsyncSession, track: Track, *, force: bool = False) -> Lyrics:
    """The track's lyrics row: from the database, or found now and stored."""

    row = await s.get(Lyrics, track.id)
    settings = await get_settings_row(s)
    auto_v2 = bool(settings.get("auto_v2", False))
    if row is not None and not force:
        if auto_v2 and row.text_id is None and not row.pinned and row.kind != "none":
            return await _upgrade_existing_row_v2(s, track, row, settings, allow_network=True)
        retry = settings["retry_days"]
        stale = row.kind == "none" and not row.pinned and retry and utcnow() - row.fetched_at > timedelta(days=retry)
        if not stale:
            return row
    active_sources = enabled(settings)
    if force:
        await ensure_row(s, track.id)
        forced_row = await s.get_one(Lyrics, track.id, with_for_update=True, populate_existing=True)
        forced_row.pinned = False
        forced_row.text_pinned = False
        forced_row.offset_ms = 0
        forced_row.variant_id = None
        forced_row.timing_id = None
        await s.flush()
        await s.execute(delete(LyricTiming).where(LyricTiming.track_id == track.id, LyricTiming.source == "mms_fa"))
        await s.execute(delete(LyricsVariant).where(LyricsVariant.track_id == track.id, LyricsVariant.source == "aligned"))
        await s.execute(
            update(TrackAudioAnalysis)
            .where(TrackAudioAnalysis.track_id == track.id)
            .values(aligner_ver=0)
        )
        await s.flush()
    if auto_v2:
        instrumental = await _probe_multi_v2(s, track, active_sources, refresh=force)
        variant = None
        sel_reason: str | None = None
    else:
        variant, instrumental = await find(s, track, active_sources, refresh=force)
        sel_reason = None
    await ensure_row(s, track.id)
    row = await s.get_one(Lyrics, track.id, with_for_update=True, populate_existing=True)
    if not force and (row.pinned or row.kind != "none"):
        return row
    was_kind = row.kind
    if force:
        row.pinned = False
        row.text_pinned = False
    if auto_v2:
        main_file = await main_of(s, track.id)
        sel = await judge.judge_track(s, track.id, file_uid=main_file.uid if main_file else None)
        sel_reason = sel.reason
        if sel.kind == "none" and instrumental:
            archive.activate(row, None, empty_source=INSTRUMENTAL)
            row.text_id = None
            row.timing_id = None
        else:
            variant = await judge.apply_selection_to_row(s, row, sel)
    else:
        archive.activate(row, variant, empty_source=INSTRUMENTAL if instrumental else None)
        if variant is not None:
            await judge.sync_track_layers(s, track.id)
    await s.flush()
    await similarity.sync_signatures(s, {track.id})
    if variant is not None and (was_kind != variant.kind or force):
        audit.record(
            s, "track", track.id, category="lyrics", kind="lyrics.updated",
            diff={"lyrics_kind": [was_kind, variant.kind]},
            meta={"source": variant.source, "kind": variant.kind, "auto_v2": auto_v2},
            reason=sel_reason if force and sel_reason else None,
            actor_kind="system", actor_label="Vocal Judge v2" if auto_v2 else variant.source,
            ref_type="lyrics_variant", ref_id=variant.id,
        )
    await _retag(s, track.id)
    if variant is not None:
        await check_recordings(s, {track.id})
    return row


async def _retag(s: AsyncSession, track_id: int) -> None:
    """The text of a track changed: its language tags follow it (app/tags.py)."""

    try:
        await tags.sync(s, [track_id])
    except SQLAlchemyError as e:  # the lyrics matter more than their tags
        log.info("lyrics: tags of track %s not updated: %r", track_id, e)


async def candidates(s: AsyncSession, track: Track) -> list[Found]:
    """What every enabled source has for the track («другой вариант»)."""
    q = await query_of(s, track)
    sources = enabled(await get_settings_row(s))
    cache = {r.source: r for r in await s.scalars(select(LyricsSourceRead).where(LyricsSourceRead.track_id == track.id))}
    variants = []
    pending = []
    for source in sources:
        key = await source_key(s, track, q, source)
        saved = cache.get(source)
        if saved is not None and fresh(saved, key):
            if saved.variant_id and (variant := await s.get(LyricsVariant, saved.variant_id)):
                variants.append(variant)
        else:
            pending.append((source, key, saved))
    started = utcnow()
    reads = await asyncio.gather(*(probe(q, source) for source, _, _ in pending))
    for (source, key, saved), (status, found, _) in zip(pending, reads, strict=True):
        if variant := await record_source(s, track.id, source, key, status, found, started, saved):
            variants.append(variant)
    variants.sort(key=lambda variant: sources.index(variant.source))
    return [Found(v.source, v.lines_json, v.plain, variant_id=v.id) for v in variants]


PROBE_WAIT_S = 15  # «Другой вариант» waits for a source this long, then says it did not answer


async def probe(query: Query, source: str) -> tuple[LyricsReadStatus, Found | None, float]:
    """One source asked for the track, on the clock: (found / none / timeout / error, the text, seconds)."""

    fn = providers.PROVIDERS.get(source)
    started = asyncio.get_running_loop().time()
    status: LyricsReadStatus = "none"
    found = None
    try:
        found = await asyncio.wait_for(fn(query), PROBE_WAIT_S) if fn else None
        if found is not None and (found.instrumental or parse.is_instrumental(found.lines, found.plain)):
            status, found = "instrumental", None
        elif found is not None and found.kind != "none":
            status = "found"
        else:
            found = None
    except TimeoutError:
        status = "timeout"
        checks.note(f"lyrics.{source}", False, "нет ответа", int((asyncio.get_running_loop().time() - started) * 1000))
    except (*EXTERNAL_ERRORS, ValueError, KeyError, RuntimeError) as e:
        log.info("lyrics: %s failed for %s - %s: %r", source, query.artist, query.title, e)
        checks.note(f"lyrics.{source}", False, checks.error_words(e), int((asyncio.get_running_loop().time() - started) * 1000))
        status = "error"
    elapsed = asyncio.get_running_loop().time() - started
    if status in ("found", "instrumental"):
        checks.note(f"lyrics.{source}", True, None, int(elapsed * 1000))
    return status, found, round(elapsed, 1)


@dataclass
class SourceResult:
    status: LyricsReadStatus
    variant: LyricsVariant | None
    seconds: float = 0
    cached: bool = False


async def source_key(s: AsyncSession, track: Track, query: Query, source: str) -> str:
    identity: list[Any] = [query.artist, query.title, query.album, query.duration_s, query.isrc, query.version, query.explicit]
    if source in ("spotify", "spicylyrics"):
        identity.append(query.spotify_id)
    elif source in ("yandex", "fkcensor"):
        identity.append(query.yandex_id)
    return archive.digest_of(identity)


def fresh(saved: LyricsSourceRead | None, key: str) -> bool:
    if saved is None or saved.query_key != key:
        return False
    lifetime = {"found": SOURCE_LIFETIME, "none": EMPTY_LIFETIME, "instrumental": EMPTY_LIFETIME}
    return utcnow() - saved.checked_at < lifetime.get(saved.status, FAILED_LIFETIME)


async def record_source(s: AsyncSession, track_id: int, source: str, key: str, status: str, found: Found | None,
                        started: datetime, saved: LyricsSourceRead | None) -> LyricsVariant | None:
    variant = None
    if found is not None:
        cleaned = clean.clean_lyrics_payload(found.lines, found.plain)
        c_lines = cleaned.lines_json
        c_plain = None if c_lines else cleaned.plain
        c_kind = parse.kind_of(c_lines, c_plain)
        if c_kind != "none":
            details = {"stripped_ads": cleaned.stripped_ads} if cleaned.stripped_ads else None
            variant = await archive.keep(
                s, track_id, source, c_kind, c_lines, c_plain, details=details, taken_at=started
            )
        else:
            status = "none"
    elif status in ("error", "timeout") and saved and saved.query_key == key and saved.variant_id:
        variant = await s.get(LyricsVariant, saved.variant_id)
    stmt = insert(LyricsSourceRead).values(track_id=track_id, source=source, query_key=key,
                                           variant_id=variant.id if variant else None, status=status, checked_at=started)
    await s.execute(stmt.on_conflict_do_update(
        index_elements=[LyricsSourceRead.track_id, LyricsSourceRead.source],
        set_={field: stmt.excluded[field] for field in ("query_key", "variant_id", "status", "checked_at")},
        where=LyricsSourceRead.checked_at <= stmt.excluded.checked_at,
    ))
    return variant


async def read_source(s: AsyncSession, track: Track, q: Query, source: str, *, refresh: bool = False) -> SourceResult:
    key = await source_key(s, track, q, source)
    saved = await s.get(LyricsSourceRead, (track.id, source))
    if not refresh and saved is not None and fresh(saved, key):
        return SourceResult(saved.status, await s.get(LyricsVariant, saved.variant_id) if saved.variant_id else None,
                            cached=True)
    started = utcnow()
    status, found, seconds = await probe(q, source)
    variant = await record_source(s, track.id, source, key, status, found, started, saved)
    return SourceResult(status, variant, seconds, cached=variant is not None and found is None)


async def ensure_row(s: AsyncSession, track_id: int) -> None:
    await s.execute(insert(Lyrics).values(track_id=track_id, kind="none")
                    .on_conflict_do_nothing(index_elements=[Lyrics.track_id]))


async def choose(s: AsyncSession, track: Track, source: str | None, *, variant_id: int | None = None) -> Lyrics:
    """The user's own choice: the text of this source, or none at all. It stays until they choose again."""

    variant = await s.get(LyricsVariant, variant_id) if variant_id else None
    if variant_id and (variant is None or variant.track_id != track.id):
        raise LookupError("Вариант текста не найден")
    if source:
        variant = (await read_source(s, track, await query_of(s, track), source)).variant
    if source and variant is None:
        raise LookupError("В этом источнике текста нет")
    await ensure_row(s, track.id)
    row = await s.get_one(Lyrics, track.id, with_for_update=True, populate_existing=True)
    if row.variant_id is None and row.kind != "none":
        await archive.selected(s, row)
    was_kind = row.kind
    changed = (variant.id if variant else None) != row.variant_id
    if changed:
        row.offset_ms = 0
    archive.activate(row, variant)
    row.pinned = True
    row.text_pinned = bool(variant is not None and variant.source == archive.MANUAL_SOURCE)
    if variant is None:
        row.text_id = None
        row.timing_id = None
    else:
        await judge.sync_track_layers(s, track.id)
    await s.flush()
    await similarity.sync_signatures(s, {track.id})
    if changed:
        audit.record(
            s, "track", track.id, category="lyrics", kind="lyrics.updated",
            diff={"lyrics_kind": [was_kind, variant.kind if variant else "none"]},
            meta={"source": variant.source if variant else "none", "kind": variant.kind if variant else "none"},
            ref_type="lyrics_variant" if variant else None,
            ref_id=variant.id if variant else None,
        )
    if variant is None:  # «no lyrics» said here outweighs a «без слов» tag taken off before

        await tags.forgive_no_words(s, [track.id])
    await _retag(s, track.id)
    if changed and variant is not None:
        await check_recordings(s, {track.id})
    return row


async def save_manual(s: AsyncSession, track: Track, raw_text: str, *, user_id: int | None = None) -> Lyrics:
    """Save user-supplied lyrics (plain text or LRC) and queue background GPU alignment & translation."""
    raw_norm = raw_text.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not raw_norm:
        raise ValueError("Текст не может быть пустым")
    parsed_lines = parse.parse_lrc(raw_norm) if parse.has_timestamps(raw_norm) else None
    cleaned = clean.clean_lyrics_payload(parsed_lines or None, None if parsed_lines else raw_norm)
    lines = cleaned.lines_json
    plain = None if lines else (cleaned.plain or raw_norm)
    kind = parse.kind_of(lines, plain)
    if kind == "none":
        raise ValueError("Текст не может быть пустым")
    details = {"user_id": user_id} if user_id is not None else None
    variant = await archive.keep(s, track.id, archive.MANUAL_SOURCE, kind, lines, plain, details=details)
    await ensure_row(s, track.id)
    row = await s.get_one(Lyrics, track.id, with_for_update=True, populate_existing=True)
    if row.variant_id is None and row.kind != "none":
        await archive.selected(s, row)
    was_kind = row.kind
    was_source = row.source
    changed = variant.id != row.variant_id
    row.offset_ms = 0
    archive.activate(row, variant)
    row.pinned = True
    row.text_pinned = True
    texts, timings, _ = await judge.sync_track_layers(s, track.id)
    manual_lt = next((t for t in texts if t.is_manual), None)
    row.text_id = manual_lt.id if manual_lt else None
    row.timing_id = next((tm.id for tm in timings if manual_lt and tm.text_id == manual_lt.id), None)
    await s.flush()
    await similarity.sync_signatures(s, {track.id})
    if changed or was_source != archive.MANUAL_SOURCE:
        audit.record(
            s, "track", track.id, category="lyrics", kind="lyrics.updated",
            diff={"lyrics_kind": [was_kind, kind]},
            meta={"source": archive.MANUAL_SOURCE, "kind": kind},
            reason="Текст добавлен вручную",
            ref_type="lyrics_variant",
            ref_id=variant.id,
        )
    # Invalidate cached vocal analysis for the main file so the GPU worker builds karaoke (`aligned`) for the new text.
    main_file = await main_of(s, track.id)
    if main_file is not None:
        await s.execute(delete(TrackAudioAnalysis).where(TrackAudioAnalysis.file_uid == main_file.uid))
    await _retag(s, track.id)
    await check_recordings(s, {track.id})
    return row


def text_of(row: Lyrics | None) -> str:
    return parse.plain_of(row.lines_json, row.plain) if row is not None and row.kind != "none" else ""


async def search(s: AsyncSession, q: str, limit: int = 300) -> list[dict[str, Any]]:
    """Tracks whose lyrics have `q` in them (`ё → е`, GIN pg_trgm indexed), with the matching line."""
    needle = " ".join(q.casefold().replace("ё", "е").split())
    # one letter finds everything; one hieroglyph is a word
    if len(needle) < 2 and not any(ord(ch) >= 0x2E80 for ch in needle):
        return []
    # `.contains(..., autoescape=True)` emits `LIKE '%needle%' ESCAPE '\'` which uses `ix_lyrics_search_text_trgm`.
    base_q = select(Lyrics, Track.nd_song_id, Track.ref).join(Track, Track.id == Lyrics.track_id)
    rows = list((await s.execute(base_q.where(Lyrics.search_text.contains(needle, autoescape=True)).limit(limit))).all())
    seen = {row.track_id for row, _, _ in rows}
    # If the user typed multiple words (e.g. from across punctuation or nearby words) and exact phrase had few hits,
    # append tracks containing every word (still GIN-indexed).
    words = [w for w in needle.split() if len(w) >= 3]
    if len(words) >= 2 and len(rows) < 20:
        extra = (await s.execute(
            base_q.where(*(Lyrics.search_text.contains(w, autoescape=True) for w in words))
            .limit(max(1, limit - len(rows))))).all()
        for item in extra:
            if item[0].track_id not in seen:
                seen.add(item[0].track_id)
                rows.append(item)
    out = []
    for row, nd_song_id, ref in rows:
        text = parse.plain_of(row.lines_json, row.plain)
        lines = text.splitlines()
        line = next((ln.strip() for ln in lines if needle in normalize_lyrics_search(ln)), "")
        if not line and len(words) >= 2:
            line = next((ln.strip() for ln in lines if all(w in normalize_lyrics_search(ln) for w in words)), "")
            if not line:
                line = next((ln.strip() for ln in lines if any(w in normalize_lyrics_search(ln) for w in words)), "")
        out.append({"track_id": row.track_id, "nd_song_id": nd_song_id, "ref": ref if dz_id(ref) else None, "line": line[:200]})
    return out


# --- background ---------------------------------------------------------------------------------------


async def stats(s: AsyncSession) -> dict[str, int]:
    total = (await s.execute(select(func.count(Track.id)))).scalar_one()
    kinds = dict((await s.execute(select(Lyrics.kind, func.count(Lyrics.track_id)).group_by(Lyrics.kind))).all())
    known = sum(kinds.values())
    return {"total": total, "word": kinds.get("word", 0), "synced": kinds.get("synced", 0), "plain": kinds.get("plain", 0),
            "none": kinds.get("none", 0), "unchecked": max(0, total - known)}


async def enqueue_scan_once(s: AsyncSession, *, delay_s: float = 0, forced: bool = False) -> None:
    """One queued scan at a time. `forced`: the admin asked for it (`on_add` off does not stop it)."""
    pending = (await s.execute(select(Job.id).where(Job.kind == "lyrics_scan", Job.status == "queued").limit(1))).scalar_one_or_none()
    if pending is None:
        await enqueue(s, "lyrics_scan", {"forced": forced}, delay_s=delay_s, priority=SCAN_PRIORITY)


@handler("lyrics_scan")
async def handle_scan(job: Job) -> None:
    """Find the lyrics of a batch of tracks that have no row yet (and, when `auto_v2` is active, migrate legacy
    unpinned `v1` rows into clean/uncensored `v2` layers); queue itself again while there are more."""
    forced = bool((job.payload_json or {}).get("forced"))
    async with session_scope() as s:
        settings = await get_settings_row(s)
        if not forced and not settings["on_add"]:
            return
        # one scan at a time: a second one (queued while the first read its batch) would read the same tracks beside
        # it and hold one more worker. It waits its turn: what came while the first was reading is its to read
        if (await s.execute(select(Job.id).where(Job.kind == "lyrics_scan", Job.status == "running", Job.id != job.id).limit(1))).scalar_one_or_none() is not None:
            raise RetryLater(SCAN_WAIT_S, "another scan is running")
        ids = list((await s.execute(
            select(Track.id).outerjoin(Lyrics, Lyrics.track_id == Track.id).where(Lyrics.track_id.is_(None))
            .order_by(Track.id.desc()).limit(SCAN_BATCH))).scalars())
        auto_v2 = bool(settings.get("auto_v2", False))
        v2_upgrade_ids: list[int] = []
        if not ids and auto_v2:
            v2_upgrade_ids = list((await s.execute(
                select(Lyrics.track_id)
                .where(Lyrics.text_id.is_(None), Lyrics.pinned.is_(False), Lyrics.kind != "none")
                .order_by((Lyrics.kind == "plain").desc(), Lyrics.track_id.desc())
                .limit(SCAN_BATCH * 2)
            )).scalars())
    if ids:
        for track_id in ids:
            try:
                async with session_scope() as s:
                    track = await s.get(Track, track_id)
                    if track is not None:
                        await ensure(s, track)
            except (*EXTERNAL_ERRORS, SQLAlchemyError, ValueError) as e:
                log.warning("lyrics: track %s failed: %r", track_id, e)
            await asyncio.sleep(SCAN_PAUSE_S)
        if len(ids) == SCAN_BATCH:
            async with session_scope() as s:
                await enqueue_scan_once(s, forced=forced)
        return

    if v2_upgrade_ids:
        for track_id in v2_upgrade_ids:
            probed_net = False
            try:
                async with session_scope() as s:
                    cur_settings = await get_settings_row(s)
                    if not cur_settings.get("auto_v2"):
                        return
                    track = await s.get(Track, track_id)
                    row = await s.get(Lyrics, track_id)
                    if track is not None and row is not None and row.text_id is None and not row.pinned and row.kind != "none":
                        was_masked = "*" in (row.plain or "") or "*" in str(row.lines_json or "")
                        probed_net = was_masked or row.kind == "plain"
                        await _upgrade_existing_row_v2(s, track, row, cur_settings, allow_network=True)
            except (*EXTERNAL_ERRORS, SQLAlchemyError, ValueError) as e:
                log.warning("lyrics v2 upgrade: track %s failed: %r", track_id, e)
            if probed_net:
                await asyncio.sleep(SCAN_PAUSE_S)
        if len(v2_upgrade_ids) == SCAN_BATCH * 2:
            async with session_scope() as s:
                await enqueue_scan_once(s, delay_s=1.0, forced=forced)


async def variants(s: AsyncSession, track_id: int) -> list[LyricsVariant]:
    """The texts the track had, the latest first."""
    return list(await s.scalars(select(LyricsVariant).where(LyricsVariant.track_id == track_id)
                                .order_by(LyricsVariant.created_at.desc(), LyricsVariant.id.desc())))
