"""Playlists (ARCHITECTURE.md): the Hub's own. A playlist holds tracks — with a file or without one, each in its
place — and keeps when each was added. «Любимое» is the playlist of `kind` "liked", one per user.

Everything here is the Hub's database only. What Navidrome and the apps that talk to it see is a mirror made
elsewhere; nothing below waits for it.
"""

from __future__ import annotations

from collections.abc import Iterable
from datetime import datetime, timedelta

from sqlalchemy import delete, func, or_, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.artists import TrackArtist
from app.models.base import utcnow
from app.models.library import LibraryEvent, Track, TrackCard, TrackFile
from app.models.playlists import Playlist, PlaylistCover, PlaylistItem

LIKED = "liked"
USER = "user"
LIKED_NAME = "Любимое"


async def create(s: AsyncSession, user_id: int, name: str, *, kind: str = USER) -> Playlist:
    p = Playlist(user_id=user_id, kind=kind, name=" ".join(name.split())[:200])
    s.add(p)
    await s.flush()
    return p


async def named(s: AsyncSession, user_id: int, name: str) -> Playlist:
    """The user's playlist of this name — made when they have none."""
    name = " ".join(name.split())[:200]
    p = (await s.execute(select(Playlist).where(Playlist.user_id == user_id, Playlist.kind == USER, Playlist.name == name)
                         .order_by(Playlist.id).limit(1))).scalar_one_or_none()
    return p if p is not None else await create(s, user_id, name)


async def liked(s: AsyncSession, user_id: int) -> Playlist:
    """«Любимое» of the user (made on the first call)."""
    p = (await s.execute(select(Playlist).where(Playlist.user_id == user_id, Playlist.kind == LIKED)
                         .order_by(Playlist.id).limit(1))).scalar_one_or_none()
    if p is None:
        # two requests at once (a page asks for the likes twice as it opens) must not make two: the database lets
        # one in, and both read it
        await s.execute(insert(Playlist).values(user_id=user_id, kind=LIKED, name=LIKED_NAME).on_conflict_do_nothing())
        p = (await s.execute(select(Playlist).where(Playlist.user_id == user_id, Playlist.kind == LIKED)
                             .order_by(Playlist.id).limit(1))).scalar_one()
    return p


async def own(s: AsyncSession, user_id: int, playlist_id: int) -> Playlist | None:
    p = await s.get(Playlist, playlist_id)
    return p if p is not None and p.user_id == user_id else None


async def of_user(s: AsyncSession, user_id: int, *, kinds: Iterable[str] = (USER,)) -> list[Playlist]:
    """Manual order, then new lists in creation order."""
    return list((await s.execute(select(Playlist).where(Playlist.user_id == user_id, Playlist.kind.in_(list(kinds)))
                                 .order_by(Playlist.position.asc().nulls_last(), Playlist.id))).scalars())


async def counts(s: AsyncSession, playlist_ids: Iterable[int]) -> dict[int, tuple[int, int, int]]:
    """playlist id -> (tracks, of them with a file, seconds)."""
    ids = list(playlist_ids)
    if not ids:
        return {}
    filed = select(TrackFile.track_id).where(TrackFile.main.is_(True)).distinct().subquery()
    rows = (await s.execute(
        select(PlaylistItem.playlist_id, func.count(PlaylistItem.id), func.count(filed.c.track_id),
               func.coalesce(func.sum(Track.duration_s), 0))
        .join(Track, Track.id == PlaylistItem.track_id)
        .outerjoin(filed, filed.c.track_id == PlaylistItem.track_id)
        .where(PlaylistItem.playlist_id.in_(ids)).group_by(PlaylistItem.playlist_id))).all()
    out = {pid: (0, 0, 0) for pid in ids}
    out.update({pid: (n, with_file, int(seconds)) for pid, n, with_file, seconds in rows})
    return out


async def items(s: AsyncSession, playlist_id: int) -> list[tuple[PlaylistItem, Track]]:
    """The playlist in its order."""
    return [(i, t) for i, t in (await s.execute(
        select(PlaylistItem, Track).join(Track, Track.id == PlaylistItem.track_id)
        .where(PlaylistItem.playlist_id == playlist_id).order_by(PlaylistItem.position, PlaylistItem.id))).all()]


async def item_refs_and_songs(s: AsyncSession, playlist_id: int) -> list[tuple[str | None, str | None]]:
    """Lightweight `(Track.ref, main TrackFile.nd_song_id)` for a playlist without loading full Track ORM rows."""
    rows = (await s.execute(
        select(Track.ref, TrackFile.nd_song_id)
        .select_from(PlaylistItem)
        .join(Track, Track.id == PlaylistItem.track_id)
        .outerjoin(TrackFile, (TrackFile.track_id == Track.id) & TrackFile.main)
        .where(PlaylistItem.playlist_id == playlist_id)
        .order_by(PlaylistItem.position, PlaylistItem.id)
    )).all()
    return [(ref, nd) for ref, nd in rows]


async def track_ids(s: AsyncSession, playlist_id: int, *, artist_id: int | None = None) -> list[int]:
    query = select(PlaylistItem.track_id).where(PlaylistItem.playlist_id == playlist_id)
    if artist_id is not None:
        query = query.where(select(TrackArtist.track_id).where(
            TrackArtist.track_id == PlaylistItem.track_id, TrackArtist.artist_id == artist_id).exists())
    return list(await s.scalars(query.order_by(PlaylistItem.position, PlaylistItem.id)))


async def lock(s: AsyncSession, playlist_id: int) -> None:
    await s.execute(select(Playlist.id).where(Playlist.id == playlist_id).with_for_update(key_share=True))


async def add(s: AsyncSession, p: Playlist, tracks: Iterable[int], *, at: datetime | None = None,
              first: bool = False) -> list[int]:
    """Put tracks into the playlist, in the order given: after the last one, or — `first` — before the first (a
    like goes on top of «Любимое»). A track that is in it already is left where it is: a playlist holds a track once.
    `at`: when they were added, if not now (an import brings the dates of the service). Returns the tracks that
    went in."""
    want = list(dict.fromkeys(tracks))
    await lock(s, p.id)
    there = set(await track_ids(s, p.id))
    want = [t for t in want if t not in there]
    if not want:
        return []
    edge = (await s.execute(select(func.min(PlaylistItem.position) if first else func.max(PlaylistItem.position))
                            .where(PlaylistItem.playlist_id == p.id))).scalar_one_or_none()
    start = (edge - len(want)) if first and edge is not None else (edge + 1) if edge is not None else 0
    now = at or utcnow()
    for k, track_id in enumerate(want):
        s.add(PlaylistItem(playlist_id=p.id, track_id=track_id, position=start + k, added_at=now))
    p.updated_at = utcnow()
    await s.flush()
    return want


async def remove_tracks(s: AsyncSession, p: Playlist, tracks: Iterable[int]) -> int:
    """Take tracks out of the playlist, every place they have in it."""
    ids = list(tracks)
    if not ids:
        return 0
    await lock(s, p.id)
    res = await s.execute(delete(PlaylistItem).where(PlaylistItem.playlist_id == p.id, PlaylistItem.track_id.in_(ids)))
    if res.rowcount:
        p.updated_at = utcnow()
    return res.rowcount or 0


async def reorder(s: AsyncSession, p: Playlist, item_ids: list[int]) -> None:
    """The playlist in a new order: the items named first, in that order, then the rest as they stood."""
    await lock(s, p.id)
    rows = {i.id: i for i, _ in await items(s, p.id)}
    requested = dict.fromkeys(item_ids)
    order = [i for i in requested if i in rows] + [i for i in rows if i not in requested]
    for position, item_id in enumerate(order):
        rows[item_id].position = position
    p.updated_at = utcnow()
    await s.flush()


async def having(s: AsyncSession, user_id: int, tracks: Iterable[int], *,
                 kinds: Iterable[str] = (USER, LIKED)) -> dict[int, set[int]]:
    """playlist id -> which of these tracks are in it, for the user's playlists that have any of them."""
    ids = list(dict.fromkeys(tracks))
    out: dict[int, set[int]] = {}
    for k in range(0, len(ids), 500):
        for pid, tid in (await s.execute(
                select(PlaylistItem.playlist_id, PlaylistItem.track_id)
                .join(Playlist, Playlist.id == PlaylistItem.playlist_id)
                .where(Playlist.user_id == user_id, Playlist.kind.in_(list(kinds)),
                       PlaylistItem.track_id.in_(ids[k:k + 500])))).all():
            out.setdefault(pid, set()).add(tid)
    return out


async def kept(s: AsyncSession, user_id: int) -> tuple[set[int], set[int]]:
    """(tracks in «Любимое», tracks in some playlist made by hand or by an import) — what the «+ / ♥ / ✓» of a
    track row goes by."""
    rows = (await s.execute(
        select(Playlist.kind, PlaylistItem.track_id).join(Playlist, Playlist.id == PlaylistItem.playlist_id)
        .where(Playlist.user_id == user_id, Playlist.kind.in_((USER, LIKED))).distinct())).all()
    return {t for kind, t in rows if kind == LIKED}, {t for kind, t in rows if kind == USER}


async def cover_keys(s: AsyncSession, playlist_ids: list[int]) -> dict[int, str]:
    """What the playlists' own pictures are kept by."""
    if not playlist_ids:
        return {}
    return dict((await s.execute(select(PlaylistCover.playlist_id, PlaylistCover.key).where(
        PlaylistCover.playlist_id.in_(playlist_ids)))).all())


async def liked_id(s: AsyncSession, user_id: int) -> int | None:
    """«Любимое» of the user, if it was made (`liked` makes it)."""
    return await s.scalar(select(Playlist.id).where(Playlist.user_id == user_id, Playlist.kind == LIKED)
                          .order_by(Playlist.id).limit(1))


async def song_ids(s: AsyncSession, playlist_id: int) -> set[str]:
    """The Navidrome songs of the playlist's tracks (main files only)."""
    return {song for song in (await s.execute(
        select(TrackFile.nd_song_id).join(PlaylistItem, PlaylistItem.track_id == TrackFile.track_id)
        .where(PlaylistItem.playlist_id == playlist_id, TrackFile.main.is_(True)).distinct())).scalars() if song}


async def trashed_song_ids(s: AsyncSession, candidate_ids: Iterable[str]) -> set[str]:
    """Navidrome song ids among `candidate_ids` whose file was already replaced or trashed by the Hub (so stale
    Navidrome stars during the rescan window do not appear as phantom foreign rows in «Любимое»)."""
    ids = list(dict.fromkeys(cid for cid in candidate_ids if cid))
    if not ids:
        return set()
    trashed_nd = LibraryEvent.meta_json["file"]["nd_song_id"].as_string()
    cutoff = utcnow() - timedelta(days=7)
    rows = (await s.execute(
        select(LibraryEvent.star_from, trashed_nd)
        .where(
            LibraryEvent.entity_type == "track",
            or_(
                LibraryEvent.star_from.in_(ids),
                (LibraryEvent.kind == "file.trashed") & (LibraryEvent.at >= cutoff) & trashed_nd.in_(ids),
            ),
        )
    )).all()
    want = set(ids)
    found: set[str] = set()
    for star_from, old_nd in rows:
        if star_from in want:
            found.add(star_from)
        if old_nd in want:
            found.add(old_nd)
    return found


async def collage_cover_urls(s: AsyncSession, playlist_id: int, limit: int = 4) -> list[str]:
    """Up to `limit` distinct external cover URLs from a playlist's catalog tracks (for 2x2 collage when Navidrome has
    no downloaded files for the playlist)."""
    rows = (await s.execute(
        select(TrackCard.card, Track.catalog)
        .select_from(PlaylistItem)
        .join(Track, Track.id == PlaylistItem.track_id)
        .outerjoin(TrackCard, TrackCard.track_id == Track.id)
        .where(PlaylistItem.playlist_id == playlist_id)
        .order_by(PlaylistItem.position, PlaylistItem.id)
        .limit(80)
    )).all()
    urls: list[str] = []
    seen: set[str] = set()
    for card, catalog in rows:
        for src in (card, catalog):
            if not isinstance(src, dict):
                continue
            url = src.get("cover_small_url") or src.get("cover_url")
            if isinstance(url, str) and url.startswith(("http://", "https://")) and url not in seen:
                seen.add(url)
                urls.append(url)
                break
        if len(urls) >= limit:
            break
    return urls


VALID_MIX_PRESETS = frozenset({"auto", "fade", "rise", "beat"})
VALID_MIX_BARS = frozenset({2, 4, 8})


async def transitions_of(s: AsyncSession, playlist_id: int) -> dict[str, dict[str, str | int]]:
    """Per-track custom mix transition settings (`{str(track_id): {"preset": ..., "bars": ...}}`) for a playlist."""
    rows = (await s.execute(
        select(PlaylistItem.track_id, PlaylistItem.mix_transition).where(
            PlaylistItem.playlist_id == playlist_id,
            PlaylistItem.mix_transition.is_not(None),
        )
    )).all()
    out: dict[str, dict[str, str | int]] = {}
    for track_id, cfg in rows:
        if not isinstance(cfg, dict):
            continue
        preset = cfg.get("preset")
        bars = cfg.get("bars")
        clean_preset = preset if isinstance(preset, str) and preset in VALID_MIX_PRESETS else "auto"
        clean_bars = bars if isinstance(bars, int) and bars in VALID_MIX_BARS else 4
        out[str(track_id)] = {"preset": clean_preset, "bars": clean_bars}
    return out


async def set_mix_enabled(s: AsyncSession, p: Playlist, enabled: bool) -> None:
    p.mix_enabled = bool(enabled)
    p.updated_at = utcnow()
    await s.flush()


async def set_item_transition(
    s: AsyncSession,
    p: Playlist,
    track_id: int,
    transition: dict[str, str | int] | None,
) -> bool:
    await lock(s, p.id)
    item = (await s.execute(
        select(PlaylistItem).where(PlaylistItem.playlist_id == p.id, PlaylistItem.track_id == track_id).limit(1)
    )).scalar_one_or_none()
    if item is None:
        return False
    item.mix_transition = transition
    p.updated_at = utcnow()
    await s.flush()
    return True


async def track_duration(s: AsyncSession, track_id: int) -> float | None:
    t = await s.get(Track, track_id)
    return float(t.duration_s) if t is not None and t.duration_s else None
