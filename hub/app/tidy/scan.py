"""The look-through of «Наведение порядка»: what the rules find, then what the AI is asked, written down as
proposals (app/tidy/kinds.py `offer`). A job of the queue (`tidy_scan`): every night after the backup, and when
somebody asks («Проверить сейчас»). Each step is a transaction of its own — an AI call takes seconds, and what was
found before it is kept whatever comes after.

A subject that has an open proposal of its section is not asked about again until that one is decided: two
proposals about one name would undo each other.

What each section finds is a module of its own: `scan_names`, `scan_versions`, `scan_artists`, `scan_lyrics`;
what they read of the library and show of a subject, `scan_subjects`.
"""

from __future__ import annotations

import logging
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app import host_guard, vocal
from app.ai import gpu_arbiter
from app.db import session_scope
from app.events import bus
from app.imports import review as import_review
from app.jobs.queue import enqueue, handler
from app.library import artists as artists_
from app.models.base import utcnow
from app.models.system import AppSetting, Job
from app.models.tidy import TidyRun
from app.tidy import (
    ai,
    ai_flush,
    areas,
    autopilot,
    editions,
    isrc_requests,
    kinds,
    progress,
    recordings,
    scan_reconcile,
    scan_tags,
    vocal_match,
)

log = logging.getLogger(__name__)

STATUS_KEY = "tidy"
JOB = "tidy_scan"
PRIORITY = -5  # the Hub's own work: never in the way of a listener's


# ---------------------------------------------------------------- what the page shows of a subject


# ---------------------------------------------------------------- the library, as the steps read it


# ---------------------------------------------------------------- names


# ---------------------------------------------------------------- versions and doubles


# ---------------------------------------------------------------- one person under two names


# ---------------------------------------------------------------- artists


# ---------------------------------------------------------------- the version a name's tail says


# ---------------------------------------------------------------- the catalogs' empty pages


# ---------------------------------------------------------------- lyrics


# ---------------------------------------------------------------- the look-through


async def status(s: AsyncSession) -> dict[str, Any]:
    row = await s.get(AppSetting, STATUS_KEY)
    return dict(row.value_json) if row is not None else {}


async def _save_status(s: AsyncSession, value: dict[str, Any]) -> None:
    row = await s.get(AppSetting, STATUS_KEY)
    if row is None:
        s.add(AppSetting(key=STATUS_KEY, value_json=value))
    else:
        row.value_json = value
    await s.flush()


async def running(s: AsyncSession) -> bool:
    return int(await s.scalar(select(func.count(Job.id)).where(Job.kind == JOB, Job.status.in_(("queued", "running")))) or 0) > 0


async def request(s: AsyncSession) -> bool:
    """Queue a look-through, unless one is queued or going. Returns whether one was queued."""

    if await running(s):
        return False
    await enqueue(s, JOB, {}, priority=PRIORITY, max_attempts=1)
    return True


async def run() -> dict[str, Any]:
    """Look through the library, each step in a transaction of its own; then do by itself what is sure in the
    areas trusted to (`autopilot.apply`). Returns the status written down."""

    host_guard.check()
    async with session_scope() as s:
        dropped = await kinds.drop_stale(s)
        dropped += await scan_reconcile.reconcile_open(s)
        row = TidyRun()
        s.add(row)
        await s.flush()
        run_id = row.id
    await progress.start(run_id)
    try:
        async with gpu_arbiter.prefer_ollama():
            checked = await recordings.run(run_id=run_id)
            host_guard.check()
            found = checked.found
            found += await ai_flush.flush_all(force=True, run_id=run_id)
            host_guard.check()
            await progress.step("editions")
            found += await editions.scan_chunked(only_dirty=True)
            async with session_scope() as s:
                await isrc_requests.request(s)
            host_guard.check()
            await progress.step("attach")
            applied_albums = await autopilot.apply(run_id, areas={areas.ALBUM_ATTACHMENTS})
            async with session_scope() as s:  # those left with nothing — by this look-through too — are let go
                if split := await artists_.split_composites(s):
                    log.info("tidy: %s catalog pages of an artist with a guest credited anew: %s", len(split), ", ".join(split[:20]))
                if forgotten := await artists_.forget_unused(s):
                    log.info("tidy: %s artists nothing is of any more, forgotten: %s", len(forgotten), ", ".join(forgotten[:20]))
            host_guard.check()
            async with session_scope() as s:
                repaired_lyrics, dropped_trunc = await vocal.repair_falsely_trimmed_karaoke(s)
                dropped += dropped_trunc
                if repaired_lyrics or dropped_trunc:
                    log.info("tidy: repaired %s truncated karaoke rows, dropped %s false truncated_audio proposals",
                             repaired_lyrics, dropped_trunc)
            async with session_scope() as s:
                promoted_imports = await import_review.promote_obvious_matches(s, run_id=run_id)
                if promoted_imports:
                    log.info("tidy: promoted %s obvious import_match proposals", promoted_imports)
            host_guard.check()
            async with session_scope() as s:
                vocal_budget = await ai.Budget.of_month(s) if ai.available() else None
                vocal_found, vocal_dropped = await vocal_match.reconcile_wrong_lyrics(s, vocal_budget)
                found += vocal_found
                dropped += vocal_dropped
            host_guard.check()
            if ai.available():
                async with session_scope() as s:
                    tag_budget = await ai.Budget.of_month(s)
                    await scan_tags.resolve_unknown_tags(s, tag_budget)
    finally:
        await progress.finish()
    dropped += checked.dropped
    done = checked.done + applied_albums + promoted_imports
    value = {"checked_at": utcnow().isoformat(), "found": found, "dropped": dropped, "ai": checked.ai_state, "done": done,
             "run_id": run_id}
    async with session_scope() as s:
        row = await s.get(TidyRun, run_id)
        if row is not None:
            row.finished_at, row.found, row.done = utcnow(), found, done
        await _save_status(s, value)
    log.info("tidy: %s proposals found, %s done by itself, %s dropped as stale, ai %s", found, done, dropped,
             checked.ai_state)
    return value


@handler(JOB)
async def handle_scan(job: Job) -> None:
    await run()
    bus.broadcast("tidy", {"kind": "checked"})
