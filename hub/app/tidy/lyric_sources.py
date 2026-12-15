"""The texts the look-through doubts, laid against the other sources of the song — in the background, one by one.

A text with a line that only looks like an advert, or with words hidden by censorship, is decided by what the other
sources of the song have (`scan_lyrics.find_lyrics`, `scan_lyrics.find_uncensored`): every enabled source is asked
for it once, until the text changes. A text found now is asked at once (its track's check, `app.tidy.recordings`);
the library's old texts the nightly look-through finds are not asked inside it — a look-through would stand while
hundreds of texts are read — but queued here (`app.tidy.lyric_requests`): read a few at a time with a pause between them, each text's proposals made and done (where
trusted to be) as soon as its sources answer. Only the doubted texts are read, never the whole library: a text
nothing is doubted of needs no other source. Until then the text waits for data («Ждём данных»).
"""

from __future__ import annotations

import logging

from sqlalchemy.exc import SQLAlchemyError

from app import host_guard
from app.db import session_scope
from app.errors import EXTERNAL_ERRORS
from app.events import bus
from app.jobs.queue import handler
from app.models.system import Job
from app.tidy import ai, autopilot, kinds, scan_lyrics
from app.tidy.lyric_requests import JOB, request

BATCH = 20  # texts a job reads before it queues the rest: it does not hold a worker for hours
PAUSE_S = 2.0  # between texts: every source is asked for each, and they are free services
log = logging.getLogger(__name__)


@handler(JOB)
async def read(job: Job) -> None:
    host_guard.check()
    ids = list(job.payload_json.get("track_ids") or [])
    now, rest = ids[:BATCH], ids[BATCH:]
    if rest:  # the rest waits in the queue, where the next look-through adds to it
        async with session_scope() as s:
            await request(s, set(rest))
    async with session_scope() as s:
        if (await autopilot.trust(s)).levels["lyrics"] == "off":
            return
    batch_ids = set(now)
    if not batch_ids:
        return
    if host_guard.paused():
        async with session_scope() as s:
            await request(s, batch_ids)
        return
    try:
        async with session_scope() as s:
            budget = await ai.Budget.of_month(s) if ai.available() else None
            await kinds.drop_stale(s, section="lyrics", track_ids=batch_ids)
            await scan_lyrics.find_lyrics(s, budget, batch_ids, pause_s=PAUSE_S)
            await scan_lyrics.find_uncensored(s, budget, batch_ids, pause_s=PAUSE_S)
        await autopilot.apply(None, areas={"lyrics"}, track_ids=batch_ids)
    except host_guard.HostPaused:
        async with session_scope() as s:
            await request(s, batch_ids)
        return
    except (*EXTERNAL_ERRORS, SQLAlchemyError, ValueError) as e:  # a source away: the next look-through queues it again
        log.info("tidy: the lyrics sources batch (%s tracks) not read: %r", len(batch_ids), e)
    bus.broadcast("tidy", {"kind": "checked"})
