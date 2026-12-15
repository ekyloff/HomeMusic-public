"""Fill recording codes for pending album attachments by exact Spotify track reference."""

from __future__ import annotations

import logging
from collections import defaultdict
from datetime import timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import host_guard
from app.catalog import corrections, release_links, spotify_session
from app.catalog.cache import cache_set_many
from app.catalog.spotify import ID
from app.db import session_scope
from app.events import bus
from app.integrations import shared_search_credential
from app.jobs.queue import handler
from app.matching.normalize import clean_isrc
from app.models.base import utcnow
from app.models.catalog import CatalogCache, CatalogCorrection
from app.models.imports import Import, ImportItem
from app.models.library import Track
from app.models.system import Job
from app.models.tidy import TidyProposal
from app.tidy import areas, autopilot, editions
from app.tidy.isrc_requests import JOB, pending_codes, request

BATCH_SIZE = 100
NO_CODE_TTL_S = 7 * 86400
log = logging.getLogger(__name__)


_miss_key = release_links.no_code_key


async def _saved_codes(s: AsyncSession, refs: list[str]) -> dict[str, str]:
    local_ref = Track.catalog["ref"].as_string()
    imported_ref = ImportItem.raw_json["catalog"]["ref"].as_string()
    local = await s.execute(select(local_ref, Track.catalog["isrc"].as_string()).where(local_ref.in_(refs)))
    imported = await s.execute(select(imported_ref, ImportItem.raw_json["catalog"]["isrc"].as_string()).join(
        Import, Import.id == ImportItem.import_id,
    ).where(Import.source == "spotify", ImportItem.external_id.in_([ref[3:] for ref in refs]), imported_ref.in_(refs)))
    codes: dict[str, set[str]] = defaultdict(set)
    for ref, raw in [*local, *imported]:
        if code := clean_isrc(raw):
            codes[ref].add(code)
    return {ref: values.pop() for ref, values in codes.items() if len(values) == 1}


async def _waiting_refs(s: AsyncSession) -> dict[str, set[tuple[int, int]]]:
    result: dict[str, set[tuple[int, int]]] = defaultdict(set)
    p = TidyProposal
    rows = await s.execute(pending_codes().with_only_columns(p.was_json["artist_id"].as_integer(), p.subject_id,
                                                        p.show_json["spotify_isrc_refs"]).order_by(p.id))
    for artist_id, subject_id, refs in rows:
        for ref in refs:
            if ref.startswith("sp:") and ID.fullmatch(ref[3:]):
                result[ref].add((artist_id, subject_id))
    return result


async def _recheck(affected: dict[int, set[int]]) -> None:
    for artist_id, release_ids in sorted(affected.items()):
        async with session_scope() as s:
            await editions.recheck_attachments(s, artist_id, release_ids)
        done = await autopilot.apply(None, areas={areas.ALBUM_ATTACHMENTS}, artist_id=artist_id)
        if done:
            bus.broadcast("artist", {"id": artist_id, "refs": []})
    bus.broadcast("tidy", {"kind": "checked"})


@handler(JOB)
async def check(job: Job) -> None:
    host_guard.check()
    async with session_scope() as s:
        if (await autopilot.trust(s)).levels[areas.ALBUM_ATTACHMENTS] == "off":
            return
        waiting = await _waiting_refs(s)
        if not waiting:
            return
        existing = dict((await s.execute(select(CatalogCorrection.ref, CatalogCorrection.active).where(
            CatalogCorrection.field == "isrc", CatalogCorrection.ref.in_(waiting),
        ))).all())
        pending = [ref for ref in waiting if ref not in existing]
        saved = await _saved_codes(s, pending) if pending else {}
        remaining = [ref for ref in pending if ref not in saved]
        misses = set(await s.scalars(select(CatalogCache.key).where(
            CatalogCache.key.in_([_miss_key(ref) for ref in remaining]),
            CatalogCache.fetched_at >= utcnow() - timedelta(seconds=NO_CODE_TTL_S),
        ))) if remaining else set()

    codes = dict(list(saved.items())[:BATCH_SIZE])
    remote = [ref for ref in remaining if _miss_key(ref) not in misses]
    batch = remote[:BATCH_SIZE - len(codes)]
    requested = False
    # Spotify has no code of them: what waited for them is a person's to decide now
    without = {ref for ref in remaining if _miss_key(ref) in misses}
    if batch and (secret := await shared_search_credential("spotify")):
        try:
            found = await spotify_session.recording_isrcs(secret, [ref[3:] for ref in batch])
        except (spotify_session.SessionError, OSError, TimeoutError) as error:
            log.info("Spotify recording metadata unavailable (%s)", type(error).__name__)
        else:
            requested = True
            remote_codes = {ref: code for ref in batch if (code := clean_isrc(found.get(ref[3:])))}
            none = {ref for ref in batch if ref not in remote_codes}
            await cache_set_many({_miss_key(ref): True for ref in none}, NO_CODE_TTL_S)
            without |= none
            codes.update(remote_codes)

    if codes:
        async with session_scope() as s:
            await corrections.remember_spotify_isrcs(s, codes)
    changed = {ref for ref, active in existing.items() if active} | codes.keys() | without
    if changed:
        affected: dict[int, set[int]] = defaultdict(set)
        for ref in changed:
            for artist_id, subject_id in waiting[ref]:
                affected[artist_id].add(subject_id)
        await _recheck(affected)
    if len(saved) > BATCH_SIZE or (len(remote) > len(batch) and (requested or not batch)):
        async with session_scope() as s:
            await request(s)
