"""Suggestions about related releases, based on the saved catalog."""

from __future__ import annotations

from collections.abc import Iterable

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app import host_guard, listen
from app.catalog import clean_editions, corrections, release_consolidation, release_matches, release_records
from app.catalog.cache import drop_artist_pages
from app.catalog.models import CatalogAlbum
from app.db import session_scope
from app.events import bus
from app.jobs.queue import handler
from app.library import artists
from app.models.artists import Artist, ArtistRef
from app.models.base import utcnow
from app.models.catalog import ArtistCatalogRelease, CatalogRelease, CatalogReleaseRef
from app.models.system import Job
from app.models.tidy import TidyProposal
from app.tidy import areas, autopilot, isrc_requests, kinds, progress
from app.tidy.edition_recheck import (
    JOB,
    ReleaseChanges,
    check_payload,
    lock_check_queue,
    queued_check,
)
from app.tidy.edition_ties import artist_records, confirmed_tie, plan


async def affected_ids(s: AsyncSession, changes: ReleaseChanges) -> set[int]:
    rows = await s.execute(select(CatalogRelease.id, CatalogRelease.edition_of_id)
                           .join(CatalogReleaseRef).where(CatalogReleaseRef.ref.in_(changes.refs)))
    ids = {ident for row in rows for ident in row if ident is not None}
    ids.update(await s.scalars(select(CatalogRelease.id).where(CatalogRelease.merged_into_id.in_(ids))))
    return ids


@handler(JOB)
async def check_refresh(job: Job) -> None:
    host_guard.check()
    artist_id = job.payload_json["artist_id"]
    async with session_scope() as s:
        await lock_check_queue(s, artist_id)
        current = await s.get_one(Job, job.id)
        changes = ReleaseChanges.model_validate(current.payload_json["changes"])
        # A retry or restart can leave behind a queued batch in addition to the one just claimed.
        for pending in await s.scalars(queued_check(artist_id)):
            changes.extend(ReleaseChanges.model_validate(pending.payload_json["changes"]))
            pending.status = "done"
        current.payload_json = check_payload(artist_id, changes)

    async with session_scope() as s:
        raw = await artist_records(s, artist_id, raw=True, include_attached=True)
        affected = await affected_ids(s, changes)
        refs = {a.ref for ident in affected for a in raw.get(ident, [])}
        before = await release_matches.groups_for(s, refs)
        corrected = []
        if refs:
            albums = [a for copies in raw.values() for a in copies]
            corrected = await corrections.reconcile(s, albums, affected=refs)
            await s.commit()
            for ref, field in corrected:
                if field == "track_title":
                    await listen.forget(ref)
            await release_matches.discover(s, albums, lambda a: release_records.get_album(a.ref), affected=refs)
        await offer_for_artist(s, artist_id, changes=changes)
        await isrc_requests.request(s)
        changed = bool(corrected or before != await release_matches.groups_for(s, refs))
        profiles = await artists.profiles(s, artist_id) if changed else []
    done = await autopilot.apply(None, areas={areas.ALBUM_ATTACHMENTS}, artist_id=artist_id)
    if changed or done:
        bus.broadcast("artist", {"id": artist_id, "refs": profiles})
    bus.broadcast("tidy", {"kind": "checked"})


async def offer_for_artist(s: AsyncSession, artist_id: int, *, changes: ReleaseChanges | None = None) -> int:
    affected = await affected_ids(s, changes) if changes is not None else None
    # Include trackless releases so `_with_tracklists()` and offline UPC/cover consolidation actually run!
    copies = await artist_records(s, artist_id, include_attached=changes is not None, require_tracks=False)
    consolidated = await release_consolidation.consolidate(s, copies, fetch_covers=changes is not None, affected=affected)
    if consolidated:
        copies = await artist_records(s, artist_id, include_attached=changes is not None, require_tracks=False)
    if await clean_editions.fold_clean_editions(s, copies):
        consolidated = True
    records = await artist_records(s, artist_id)
    if consolidated:
        await drop_artist_pages(s, artist_id)
    if changes is not None and consolidated:
        affected = await affected_ids(s, changes)
    count = await _offer(s, artist_id, records, affected=affected, changes=changes)
    if changes is None:
        await s.execute(
            update(Artist).where(Artist.id == artist_id).values(editions_dirty=False, editions_checked_at=utcnow())
        )
    return count


async def recheck_attachments(s: AsyncSession, artist_id: int, release_ids: set[int]) -> None:
    await _offer(s, artist_id, await artist_records(s, artist_id), affected=release_ids)


async def _offer(s: AsyncSession, artist_id: int, records: dict[int, list[CatalogAlbum]], *,
                 affected: set[int] | None = None, changes: ReleaseChanges | None = None) -> int:
    trust = await autopilot.trust(s)
    subjects, proposals = await plan(s, records, affected=affected, changes=changes,
                                    allow_attachments=trust.levels[areas.ALBUM_ATTACHMENTS] != "off")
    query = select(TidyProposal).where(TidyProposal.kind == "album_edition", TidyProposal.state == "open",
                                       TidyProposal.was_json["artist_id"].as_integer() == artist_id)
    if subjects is not None:
        query = query.where(TidyProposal.subject_id.in_(subjects) | TidyProposal.to_json["into"].as_integer().in_(affected))
    opened = {(p.subject_id, p.to_json["into"]): p for p in await s.scalars(query.order_by(TidyProposal.id).with_for_update())}
    count = 0
    for ident, target_id, reason, show in proposals:
        before = {"artist_id": artist_id, "into": target_id}
        if show["attachment"]:
            before["attachment"] = True
        if proposal := opened.pop((ident, target_id), None):
            if proposal.show_json.get("manual_review"):
                show["manual_review"] = True
            proposal.show_json, proposal.why, proposal.was_json = show, reason, before
            proposal.sure = confirmed_tie(show)
            continue
        count += await kinds.offer(s, kind="album_edition", subject_type="release", subject_id=ident,
                                   was=before, to={"into": target_id}, show=show, by="rule",
                                   sure=confirmed_tie(show), why=reason)
    for proposal in opened.values():
        await s.delete(proposal)
    return count


async def _scan_artist_ids(s: AsyncSession, *, only_dirty: bool) -> list[int]:
    query = select(ArtistRef.artist_id).join(
        ArtistCatalogRelease, ArtistCatalogRelease.profile_ref == ArtistRef.ref,
    )
    if not only_dirty:
        return list(await s.scalars(query.distinct()))
    dirty = set(await s.scalars(
        query.join(Artist, Artist.id == ArtistRef.artist_id)
        .where(Artist.merged_into_id.is_(None), Artist.editions_dirty.is_(True))
        .distinct()
    ))
    open_unconfirmed = set(await s.scalars(
        select(TidyProposal.was_json["artist_id"].as_integer())
        .where(
            TidyProposal.kind == "album_edition",
            TidyProposal.state == "open",
            TidyProposal.sure.is_(False),
        )
        .distinct()
    ))
    dirty.update(aid for aid in open_unconfirmed if isinstance(aid, int))
    return sorted(dirty)


async def scan(s: AsyncSession, artist_ids: Iterable[int] | None = None, *, only_dirty: bool = False) -> int:
    if artist_ids is None:
        artist_ids = await _scan_artist_ids(s, only_dirty=only_dirty)

    artist_ids = list(artist_ids)
    await progress.more(len(artist_ids))
    found = 0
    for ident in artist_ids:
        found += await offer_for_artist(s, ident)
        await progress.tick()
    return found


async def scan_chunked(
    artist_ids: Iterable[int] | None = None,
    *,
    only_dirty: bool = True,
    batch_size: int = 10,
) -> int:
    """Scan artists in small independent DB transactions so the nightly scan never holds one giant transaction."""
    if artist_ids is None:
        async with session_scope() as s:
            ids = await _scan_artist_ids(s, only_dirty=only_dirty)
    else:
        ids = list(artist_ids)
    await progress.more(len(ids))
    found = 0
    for start in range(0, len(ids), batch_size):
        chunk = ids[start : start + batch_size]
        async with session_scope() as s:
            for ident in chunk:
                found += await offer_for_artist(s, ident)
                await progress.tick()
    return found


