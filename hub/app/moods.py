"""Zero-shot audio mood inference using the local GPU `embedder` (MuQ-MuLan audio-text space).

Scores already-computed track audio embeddings against curated English prompts for each canonical mood in
`tag_taxonomy.CANONICAL_MOODS`. Results are calibrated via library-wide z-scores inside `embedder`'s `/classify`
endpoint and saved under `Track.genre_sources["embedder"]` so `tags.sync` projects them into «Настроение» alongside
Last.fm listener tags while preserving full source attribution.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from datetime import timedelta

from sqlalchemy import or_, select
from sqlalchemy.exc import SQLAlchemyError

from app import audit, host_guard, tags
from app.ai import gpu_arbiter
from app.db import session_scope
from app.events import bus
from app.mixes import embedder
from app.models.base import utcnow
from app.models.library import Track, TrackFile

log = logging.getLogger(__name__)

BATCH_SIZE = 200
REFRESH = timedelta(days=90)
RETRY_MISSING = timedelta(days=1)

# Canonical Russian mood -> descriptive English audio prompts encoded once in MuQ-MuLan's joint text-audio space.
MOOD_PROMPTS: dict[str, list[str]] = {
    "Спокойное": [
        "calm relaxing chill peaceful music",
        "soft mellow soothing gentle ambient mood",
    ],
    "Энергичное": [
        "energetic upbeat high energy driving music",
        "fast intense workout adrenaline pump track",
    ],
    "Грустное": [
        "sad melancholic emotional bittersweet song",
        "heartbreak lonely nostalgic slow sorrowful music",
    ],
    "Мрачное": [
        "dark eerie brooding atmospheric gothic music",
        "ominous haunting moody shadowy nocturnal sound",
    ],
    "Танцевальное": [
        "danceable groovy upbeat club party rhythm",
        "catchy bouncy dance floor clubbing beat",
    ],
    "Романтичное": [
        "romantic dreamy warm tender love song",
        "intimate sensual soft affectionate ballad",
    ],
    "Агрессивное": [
        "aggressive heavy angry fierce intense music",
        "brutal raw loud distorted rage sound",
    ],
    "Светлое": [
        "happy cheerful sunny joyful uplifting music",
        "bright playful feel-good optimistic summer song",
    ],
}

# Audio context & vocal attributes scored in the same MuQ-MuLan `/classify` pass (zero extra GPU cost).
CONTEXT_PROMPTS: dict[str, list[str]] = {
    "Акустика": [
        "unplugged acoustic guitar stripped down acoustic performance",
        "intimate solo acoustic instrument music without heavy electronics",
    ],
    "Концерт": [
        "live concert recording with audience applause and crowd cheering",
        "live stage performance music recorded in front of an audience",
    ],
}

VOCAL_PROMPTS: dict[str, list[str]] = {
    "_instrumental": [
        "purely instrumental music with no vocals and no singing",
        "instrumental soundtrack melody without human voice",
    ],
    "_vocal": [
        "song with clear human singing voice and vocal lyrics",
        "lead vocalist singing words over music",
    ],
}

ALL_PROMPTS: dict[str, list[str]] = {**MOOD_PROMPTS, **CONTEXT_PROMPTS, **VOCAL_PROMPTS}

MIN_ACOUSTIC_Z = 1.35
MIN_LIVE_Z = 1.45
MIN_INSTRUMENTAL_Z = 1.15
MIN_INSTRUMENTAL_GAP = 1.0

# Mutually contradictory mood pairs that should never be co-assigned from audio alone.
_CONFLICTS: tuple[frozenset[str], ...] = (
    frozenset({"Спокойное", "Агрессивное"}),
    frozenset({"Спокойное", "Энергичное"}),
    frozenset({"Грустное", "Светлое"}),
)

MIN_PRIMARY_Z = 1.0
MIN_CLEAR_Z = 0.85
MIN_CLEAR_MARGIN = 0.35
MIN_SECONDARY_Z = 1.1
MAX_SECONDARY_GAP = 0.45


def pick_moods(zscores: dict[str, float]) -> list[str]:
    """Select 0..2 confident canonical moods from calibrated z-scores."""
    ranked = sorted(
        ((mood, float(z)) for mood, z in zscores.items() if mood in MOOD_PROMPTS),
        key=lambda item: item[1],
        reverse=True,
    )
    if not ranked:
        return []
    first_mood, first_z = ranked[0]
    third_z = ranked[2][1] if len(ranked) >= 3 else 0.0
    if first_z < MIN_PRIMARY_Z and not (first_z >= MIN_CLEAR_Z and first_z - third_z >= MIN_CLEAR_MARGIN):
        return []

    chosen = [first_mood]
    for mood, z in ranked[1:]:
        if z < MIN_SECONDARY_Z or first_z - z > MAX_SECONDARY_GAP:
            break
        if any(frozenset({first_mood, mood}) == pair for pair in _CONFLICTS):
            continue
        chosen.append(mood)
        break
    return chosen


def pick_audio_contexts(zscores: dict[str, float]) -> list[str]:
    """Select confident canonical context tags (`Акустика`, `Концерт`) from MuQ-MuLan z-scores."""
    out: list[str] = []
    if float(zscores.get("Акустика", 0.0)) >= MIN_ACOUSTIC_Z:
        out.append("Акустика")
    if float(zscores.get("Концерт", 0.0)) >= MIN_LIVE_Z:
        out.append("Концерт")
    return out


def is_likely_instrumental(zscores: dict[str, float]) -> bool:
    """True when MuQ-MuLan strongly prefers instrumental over vocal."""
    inst = float(zscores.get("_instrumental", 0.0))
    voc = float(zscores.get("_vocal", 0.0))
    return inst >= MIN_INSTRUMENTAL_Z and (inst - voc) >= MIN_INSTRUMENTAL_GAP


async def infer_batch(limit: int = BATCH_SIZE) -> int:
    """Classify a batch of embedded library tracks and sync their «Настроение» tags.

    Returns how many due tracks were processed (0 when caught up or embedder is not configured).
    """
    if not embedder.configured() or host_guard.paused() or gpu_arbiter.ollama_preferred():
        return 0
    now = utcnow()
    due = or_(Track.moods_checked_at.is_(None), Track.moods_checked_at <= now - REFRESH)
    async with session_scope() as s:
        rows = (await s.execute(
            select(Track.id, TrackFile.nd_song_id)
            .join(TrackFile, (TrackFile.track_id == Track.id) & TrackFile.main.is_(True))
            .where(due, TrackFile.nd_song_id.is_not(None))
            .order_by(Track.moods_checked_at.asc().nulls_first(), Track.id.desc())
            .limit(limit)
        )).all()
    if not rows:
        return 0

    key_to_track = {embedder.song_key(nd_id): tid for tid, nd_id in rows if nd_id}
    if not key_to_track:
        return 0

    async with embedder.EmbedderClient() as client:
        result = await client.classify(list(key_to_track), ALL_PROMPTS)

    missing_keys = set(result.missing)
    changed: list[int] = []
    async with session_scope() as s:
        ids = list(key_to_track.values())
        current = {t.id: t for t in await s.scalars(select(Track).where(Track.id.in_(ids)))}
        for key, tid in key_to_track.items():
            track = current.get(tid)
            if track is None:
                continue
            if key in missing_keys or key not in result.zscores:
                # Track audio is not embedded yet — retry once embedder catches up.
                track.moods_checked_at = now - REFRESH + RETRY_MISSING
                continue
            zs = result.zscores[key]
            inferred = [*pick_moods(zs), *pick_audio_contexts(zs)]
            source_values = dict(track.genre_sources or {})
            if inferred:
                source_values["embedder"] = inferred
            else:
                source_values.pop("embedder", None)
            if source_values != (track.genre_sources or {}):
                was_moods = list((track.genre_sources or {}).get("embedder") or [])
                track.genre_sources = source_values or None
                changed.append(track.id)
                added_m = [x for x in inferred if x not in was_moods]
                removed_m = [x for x in was_moods if x not in inferred]
                if added_m or removed_m:
                    audit.record(
                        s, "track", track.id, category="tags", kind="audio.analyzed",
                        diff={
                            **({"tags_added": added_m} if added_m else {}),
                            **({"tags_removed": removed_m} if removed_m else {}),
                        },
                        reason="Определены настроение и контекст по звучанию",
                        actor_kind="ai", actor_label="MuQ-MuLan",
                    )
            track.moods_checked_at = now
        if changed:
            await s.flush()
            await tags.sync(s, changed)
    if changed:
        bus.broadcast("genres", {})
    return len(rows)


_wake_event: asyncio.Event | None = None


def wake() -> None:
    if _wake_event is not None:
        _wake_event.set()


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
    """Background worker loop inferring audio moods while embedder is available."""
    global _wake_event
    _wake_event = asyncio.Event()
    await _sleep_or_wake(30)
    down_logged = False
    while True:
        delay = 600
        try:
            if host_guard.paused() or gpu_arbiter.ollama_preferred():
                await _sleep_or_wake(30)
                continue
            n = await infer_batch()
            down_logged = False
            if n >= BATCH_SIZE:
                delay = 5
            elif n > 0:
                delay = 30
        except embedder.EmbedderDown as e:
            if not down_logged:
                log.info("moods: embedder unavailable (%s); will retry later", e)
                down_logged = True
            delay = 60 if host_guard.paused() else 300
        except (OSError, RuntimeError, ValueError, SQLAlchemyError):
            log.exception("mood inference failed")
            delay = 300
        await _sleep_or_wake(delay)
