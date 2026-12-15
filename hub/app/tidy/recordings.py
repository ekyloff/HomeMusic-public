"""The same recording checks for a nightly pass and a changed track."""

from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy import select

from app import host_guard
from app.db import session_scope
from app.events import bus
from app.jobs.queue import handler
from app.library import acoustic
from app.lyrics import similarity
from app.models.library import Track
from app.models.system import Job
from app.tidy import ai, autopilot, kind_lyrics, kinds, progress, scan_artists, scan_lyrics, scan_names, scan_versions
from app.tidy.recheck import JOB, lock_check_queue, queued_check


@handler(JOB)
async def check_recording(job: Job) -> None:
    track_id = job.payload_json["track_id"]
    async with session_scope() as s:
        await lock_check_queue(s, track_id)
        for pending in await s.scalars(queued_check(track_id).where(Job.id != job.id)):
            pending.status = "done"

    await run(track_id=track_id)
    bus.broadcast("tidy", {"kind": "checked"})


@dataclass
class Result:
    found: int = 0
    done: int = 0
    dropped: int = 0
    ai_state: str = "off"


async def _run_single(track_id: int, run_id: int | None) -> Result:
    """Fast single-track real-time path: shares one DB session when no intermediate mutation occurs."""
    result = Result()
    scope = {track_id}
    affected = {track_id}

    async with session_scope() as s:
        trust = await autopilot.trust(s)
        on = {area for area, level in trust.levels.items() if level != "off"}
        budget = await ai.Budget.of_month(s) if ai.available() else None
        result.ai_state = "off" if budget is None else "ok" if budget.left else "limit"

        if "lyrics" in on:
            affected.update(await kind_lyrics.lyrics_waiting(s, scope))
        result.dropped += await kinds.drop_stale(s, track_ids=scope)

        if "titles" in on:
            f_titles = await scan_names.find_titles(s, track_id)
            result.found += f_titles
            if f_titles:
                await s.commit()
                result.done += await autopilot.apply(run_id, areas={"titles"}, track_ids=scope)

        deferred_areas: set[str] = set()
        if "artists" in on:
            f_art = await scan_artists.find_for_track(s, track_id)
            result.found += f_art
            if f_art:
                deferred_areas.add("artists")

        if "cyrillic" in on:
            f_cyr = await scan_names.find_cyrillic(s, budget, track_id, defer_ai=True)
            result.found += f_cyr
            if f_cyr:
                deferred_areas.add("cyrillic")

        if "doubles" in on:
            if result.done > 0:
                result.dropped += await kinds.drop_stale(s, section="versions", track_ids=scope)
            f_dbl = await scan_versions.find_doubles(s, track_id, related_ids=affected)
            result.found += f_dbl
            if f_dbl:
                await s.commit()
                result.done += await autopilot.apply(run_id, areas={"doubles"}, track_ids=scope)

        focus = [track_id]
        if "versions" in on:
            if result.done and await s.get(Track, track_id) is None:
                focus = list(await s.scalars(select(Track.id).where(Track.id.in_(affected)).order_by(Track.id)))
            f_ver = 0
            for ident in focus:
                f_ver += await scan_versions.find_versions(s, budget, ident, defer_ai=True)
                f_ver += await scan_versions.find_version_tails(s, budget, ident, defer_ai=True)
            result.found += f_ver
            if f_ver:
                deferred_areas.add("versions")
                affected.update(await kind_lyrics.lyrics_waiting(s, set(focus)))

        if "lyrics" in on:
            if result.done > 0:
                result.dropped += await kinds.drop_stale(s, section="lyrics", track_ids=affected)
            f_lyr = await scan_lyrics.find_lyrics(s, budget, affected, defer_ai=True)
            f_unc = await scan_lyrics.find_uncensored(s, budget, affected, defer_ai=True)
            result.found += f_lyr + f_unc
            if f_lyr or f_unc:
                deferred_areas.add("lyrics")

    if deferred_areas:
        if "artists" in deferred_areas:
            result.done += await autopilot.apply(run_id, areas={"artists"}, track_ids=None)
            deferred_areas.discard("artists")
        if deferred_areas:
            result.done += await autopilot.apply(run_id, areas=deferred_areas, track_ids=affected)
    return result


async def run(*, track_id: int | None = None, run_id: int | None = None) -> Result:
    if track_id is not None:
        return await _run_single(track_id, run_id)
    result = Result()
    scope = None
    affected = None
    defer_ai = False

    async def apply(area: str, ids: set[int] | None = scope, *, new_found: int = 1) -> int:
        if scope is not None and new_found == 0 and area != "artists":
            return 0
        got = await autopilot.apply(run_id, areas={area}, track_ids=ids if area != "artists" else None)
        result.done += got
        return got

    async with session_scope() as s:
        trust = await autopilot.trust(s)
        if affected is not None:
            affected.update(await kind_lyrics.lyrics_waiting(s, scope))
            result.dropped += await kinds.drop_stale(s, track_ids=scope)
        budget = await ai.Budget.of_month(s) if ai.available() else None
    on = {area for area, level in trust.levels.items() if level != "off"}

    async def step(key: str) -> None:  # the whole library's look-through: how far it has got
        host_guard.check()
        if scope is None:
            await progress.step(key)

    await step("titles")
    if "titles" in on:
        async with session_scope() as s:
            f_titles = await scan_names.find_titles(s, track_id)
            result.found += f_titles
        await apply("titles", new_found=f_titles)

    await step("artists")
    shared_lyric_pairs: list[tuple[int, int, float]] | None = None
    if scope is None and on & {"artists", "doubles"}:
        await acoustic.compare_new(None)
    if scope is None and "artists" in on:
        async with session_scope() as s:
            result.found += await scan_artists.find_profiles(s)
        async with session_scope() as s:
            # Run deterministic `ONE_NAME` and artist matching BEFORE `find_twins` so same-name twins don't block it.
            result.found += await scan_artists.find_artists(s, budget)
        async with session_scope() as s:
            shared_lyric_pairs = await similarity.find_lyric_twin_pairs(s)
            result.found += await scan_artists.find_twins(s, budget, lyric_pairs=shared_lyric_pairs)
        await apply("artists")
    elif scope is not None and track_id is not None and "artists" in on:
        # O(1) real-time deterministic artist & empty-profile check for newly arrived/edited tracks.
        async with session_scope() as s:
            f_art = await scan_artists.find_for_track(s, track_id)
            result.found += f_art
        if f_art:
            await apply("artists", new_found=f_art)

    await step("cyrillic")
    if "cyrillic" in on:  # what a catalog writes in Cyrillic needs no AI
        async with session_scope() as s:
            f_cyr = await scan_names.find_cyrillic(s, budget, track_id, defer_ai=defer_ai)
            result.found += f_cyr
        await apply("cyrillic", new_found=f_cyr)

    await step("doubles")
    if on & {"doubles", "versions"} and (scope is None or result.done > 0):
        async with session_scope() as s:
            result.dropped += await kinds.drop_stale(s, section="versions", track_ids=scope)
    if "doubles" in on:
        async with session_scope() as s:
            f_dbl = await scan_versions.find_doubles(s, track_id, related_ids=affected)
            result.found += f_dbl
        await apply("doubles", new_found=f_dbl)

    await step("versions")
    if "versions" in on:
        focus = [track_id]
        if track_id is not None and result.done:
            async with session_scope() as s:
                if await s.get(Track, track_id) is None:
                    focus = list(await s.scalars(select(Track.id).where(Track.id.in_(affected)).order_by(Track.id)))
        f_ver = 0
        async with session_scope() as s:
            for ident in focus:
                f_ver += await scan_versions.find_versions(
                    s, budget, ident, lyric_pairs=shared_lyric_pairs, defer_ai=defer_ai,
                )
        async with session_scope() as s:
            for ident in focus:
                f_ver += await scan_versions.find_version_tails(s, budget, ident, defer_ai=defer_ai)
            if affected is not None:
                affected.update(await kind_lyrics.lyrics_waiting(s, set(focus)))
        result.found += f_ver
        await apply("versions", set(focus) if scope is not None else None, new_found=f_ver)

    await step("lyrics")
    if "lyrics" in on:
        if scope is None or result.done > 0:
            async with session_scope() as s:
                result.dropped += await kinds.drop_stale(s, section="lyrics", track_ids=affected)
        async with session_scope() as s:
            f_lyr = await scan_lyrics.find_lyrics(s, budget, affected, defer_ai=defer_ai)
            f_unc = await scan_lyrics.find_uncensored(s, budget, affected, defer_ai=defer_ai)
            result.found += f_lyr + f_unc
        await apply("lyrics", affected, new_found=f_lyr + f_unc)
    result.ai_state = "off" if budget is None else "ok" if budget.left else "limit"
    return result
