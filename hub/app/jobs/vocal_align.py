"""Single-track GPU vocal karaoke realignment job (`lyrics_vocal_align`)."""

from __future__ import annotations

import asyncio

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import vocal
from app.db import session_scope
from app.events import bus
from app.jobs.queue import RetryLater, enqueue, handler
from app.library.layout import library_abs
from app.mixes import embedder
from app.models.library import Track, TrackFile
from app.models.system import Job


async def enqueue_realign(s: AsyncSession, track_id: int) -> bool:
    """Queue an immediate single-track GPU vocal alignment job when `embedder` is configured and a main file exists."""
    if not embedder.configured():
        return False
    file_id = await s.scalar(
        select(TrackFile.id).where(TrackFile.track_id == track_id, TrackFile.main.is_(True)).limit(1)
    )
    if file_id is None:
        return False
    await enqueue(s, "lyrics_vocal_align", {"track_id": track_id}, priority=15)
    return True


@handler("lyrics_vocal_align")
async def handle_lyrics_vocal_align(job: Job) -> None:
    raw_tid = (job.payload_json or {}).get("track_id")
    track_id = int(raw_tid) if isinstance(raw_tid, (int, float)) else 0
    if track_id <= 0 or not embedder.configured():
        return
    async with session_scope() as s:
        track = await s.get(Track, track_id)
        file = await s.scalar(
            select(TrackFile).where(TrackFile.track_id == track_id, TrackFile.main.is_(True)).limit(1)
        )
        if track is None or file is None:
            return
        if not await asyncio.to_thread(library_abs(file.path).is_file):
            return
        req = await vocal.prepare_vocal_request(s, track, file)
    try:
        async with embedder.EmbedderClient() as client:
            res = await client.analyze_vocal(
                req.file_path,
                lyrics_lines=req.lines,
                line_starts_ms=req.line_starts,
                language=req.lang_hint,
                watch_words=req.watch,
                expected_duration_ms=req.expected_duration_ms,
            )
    except embedder.EmbedderDown as exc:
        vocal.request_wake()
        raise RetryLater(45, str(exc)) from exc
    async with session_scope() as s:
        track = await s.get(Track, track_id)
        file = await s.get(TrackFile, req.file_id)
        if track is None or file is None or file.uid != req.file_uid:
            return
        await vocal.apply_vocal_result(s, track, file, req, res)
    bus.broadcast("audio_intel", {"track_id": track_id, "lyrics_updated": True})
