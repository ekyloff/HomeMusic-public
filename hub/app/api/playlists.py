"""Playlists (app/playlists.py): the Hub's own. A playlist's `id` here is the Hub's; Navidrome has a mirror of it
(app/playlists_mirror.py) and is not asked about anything on these pages except what its songs look like."""

import asyncio
import io
import json
import logging
import uuid
from urllib.parse import quote

from fastapi import APIRouter, Depends, File, HTTPException, Query, Request, Response, UploadFile
from PIL import Image, ImageOps
from sqlalchemy import delete as sa_delete
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app import accounts, playlists, quotas, telegram_share
from app.api.schemas.common import OkOut
from app.api.schemas.medialib import PlaylistAddIn, PlaylistPageOut
from app.api.schemas.playlists import (
    PlaylistCreateIn,
    PlaylistMembershipIn,
    PlaylistMembershipManyIn,
    PlaylistMixIn,
    PlaylistOfSongOut,
    PlaylistOfSongsOut,
    PlaylistOut,
    PlaylistOwnerOut,
    PlaylistPeaksOut,
    PlaylistRecAddIn,
    PlaylistRecAddOut,
    PlaylistRecHideIn,
    PlaylistRecsOut,
    PlaylistRemoveIn,
    PlaylistRenameIn,
    PlaylistSongsIn,
    PlaylistTransitionIn,
    PlaylistTransitionOut,
    PlaylistVisibilityIn,
)
from app.api.wave import track_outs
from app.auth import current_user
from app.db import get_session
from app.errors import EXTERNAL_ERRORS
from app.events import bus
from app.jobs.queue import notify
from app.library import cards, upgrade
from app.library.files import main_of
from app.library.layout import library_abs
from app.matching.normalize import fingerprint
from app.mixes import playlist_recs
from app.models.accounts import User
from app.models.playlists import Playlist, PlaylistCover, SavedPlaylist
from app.net import make_client
from app.playlists_mirror import MIX, drop_mirror, enqueue_mirror
from app.schema import Schema
from app.tags import known_tracks

router = APIRouter(prefix="/api/playlists", tags=["playlists"])
log = logging.getLogger(__name__)


COVER_PX = 600
COVER_MAX_BYTES = 20 * 1024 * 1024
VIEWED = (playlists.USER, MIX)  # what can be opened as a playlist («Любимое» has a page of its own)


def _id(playlist_id: str) -> int:
    if not playlist_id.isdigit():
        raise HTTPException(404, "Плейлист не найден")
    return int(playlist_id)


async def _own(s: AsyncSession, user: User, playlist_id: str, *, change: bool = False) -> Playlist:
    """The user's playlist; `change`: one that is theirs to change («Микс дня» is the Hub's)."""
    p = await playlists.own(s, user.id, _id(playlist_id))
    if p is None or p.kind not in VIEWED or (change and p.kind != playlists.USER):
        raise HTTPException(404, "Плейлист не найден")
    return p


async def _viewable(s: AsyncSession, user: User, playlist_id: str) -> Playlist:
    """Own playlist, or another user's public playlist (when the owner exposes playlists)."""
    p = await s.get(Playlist, _id(playlist_id))
    if p is None or p.kind not in VIEWED:
        raise HTTPException(404, "Плейлист не найден")
    if p.user_id == user.id:
        return p
    if p.kind != playlists.USER or not p.is_public:
        raise HTTPException(404, "Плейлист не найден")
    owner = await s.get(User, p.user_id)
    if owner is None or not owner.show_playlists:
        raise HTTPException(404, "Плейлист не найден")
    return p


async def _outs(
    s: AsyncSession,
    rows: list[Playlist],
    *,
    viewer_id: int | None = None,
    saved_ids: set[int] | None = None,
) -> list[PlaylistOut]:
    numbers = await playlists.counts(s, [p.id for p in rows])
    keys = await playlists.cover_keys(s, [p.id for p in rows])
    names = await accounts.usernames(s, {p.user_id for p in rows}) if rows else {}
    saved_set = saved_ids or set()
    out = []
    for p in rows:
        total, filed, seconds = numbers.get(p.id, (0, 0, 0))
        if key := keys.get(p.id):
            cover = f"/api/playlists/{p.id}/cover?v={key}"
        elif p.nd_cover and filed:
            cover = f"/api/nd/cover/{quote(p.nd_cover, safe='')}?v={filed}"  # it changes with the songs
        elif total:
            cover = f"/api/playlists/{p.id}/collage?v={total}"
        else:
            cover = None
        is_mine = viewer_id is None or p.user_id == viewer_id
        owner_name = names.get(p.user_id) if p.kind == playlists.USER else None
        out.append(PlaylistOut(
            id=str(p.id),
            name=p.name,
            editable=p.kind == playlists.USER and is_mine,
            song_count=filed,
            pending_count=total - filed,
            duration_s=seconds,
            cover_art=p.nd_cover,
            cover_url=cover,
            kind=p.kind,
            owners=[PlaylistOwnerOut(id=p.user_id, name=owner_name)] if owner_name else [],
            is_public=bool(p.is_public),
            mix_enabled=bool(p.mix_enabled),
            saved=p.id in saved_set,
            owner_id=p.user_id if p.kind == playlists.USER else None,
            owner_name=owner_name,
        ))
    return out


async def _out(s: AsyncSession, p: Playlist, *, viewer_id: int | None = None, saved: bool = False) -> PlaylistOut:
    return (await _outs(s, [p], viewer_id=viewer_id, saved_ids={p.id} if saved else set()))[0]


def _say(user_id: int, playlist_id: int) -> None:
    """A playlist was made, changed or deleted: every open page of the user's hears it (the list of playlists in
    the side panel, the «+ / ✓» of the track rows) — whichever page, tab or device the change was made on."""
    bus.publish(user_id, "library", {"kind": "playlist", "playlist_id": str(playlist_id)})


async def _changed(s: AsyncSession, *rows: Playlist) -> None:
    """Commit, have the mirrors of these playlists follow, and say that they changed."""
    said = [(p.user_id, p.id) for p in rows]
    for p in rows:
        if p.kind == playlists.USER:
            await enqueue_mirror(s, p.id)
    await s.commit()
    notify()
    for user_id, playlist_id in said:
        _say(user_id, playlist_id)


@router.get("", response_model=list[PlaylistOut])
async def list_playlists(user: User = Depends(current_user), s: AsyncSession = Depends(get_session, scope="function")):
    # Own playlists + saved public playlists of other users.
    own_rows = await playlists.of_user(s, user.id)
    saved_rows = list((await s.scalars(
        select(Playlist)
        .join(SavedPlaylist, SavedPlaylist.playlist_id == Playlist.id)
        .join(User, User.id == Playlist.user_id)
        .where(
            SavedPlaylist.user_id == user.id,
            Playlist.kind == playlists.USER,
            Playlist.user_id != user.id,
            Playlist.is_public.is_(True),
            User.show_playlists.is_(True),
        )
        .order_by(SavedPlaylist.created_at.desc(), Playlist.id.desc())
    )).all())
    saved_ids = {p.id for p in saved_rows}
    return await _outs(s, [*own_rows, *saved_rows], viewer_id=user.id, saved_ids=saved_ids)


class PlaylistPositionsIn(Schema):
    previous: list[str]
    playlist_ids: list[str]


@router.put("/order")
async def order_playlists(body: PlaylistPositionsIn, user: User = Depends(current_user),
                          s: AsyncSession = Depends(get_session, scope="function")) -> OkOut:
    # Serialize edits before reading the previous order. A concurrent new list always appends.
    await accounts.lock_user(s, user.id)
    rows = {str(p.id): p for p in await playlists.of_user(s, user.id)}
    if list(rows) != body.previous:
        raise HTTPException(409, "Список плейлистов изменился. Откройте редактор заново.")
    if len(body.playlist_ids) != len(rows) or set(body.playlist_ids) != rows.keys():
        raise HTTPException(422, "Каждый плейлист должен встречаться ровно один раз")
    for position, pid in enumerate(body.playlist_ids, start=1):
        rows[pid].position = position
    await s.commit()
    bus.publish(user.id, "library", {"kind": "playlist"})
    return OkOut()


@router.get("/of-track", response_model=list[PlaylistOfSongOut])
async def of_track(track_id: int, user: User = Depends(current_user),
                   s: AsyncSession = Depends(get_session, scope="function")):
    """The user's playlists for a track's «in playlists» window: which of them have the track, in the listener's order."""
    rows = await playlists.of_user(s, user.id)
    has = await playlists.having(s, user.id, [track_id], kinds=(playlists.USER,))
    return [PlaylistOfSongOut(**o.model_dump(), has=p.id in has) for p, o in zip(rows, await _outs(s, rows), strict=True)]


class MembersOut(Schema):
    track_ids: list[int]


@router.get("/members")
async def members(user: User = Depends(current_user), s: AsyncSession = Depends(get_session, scope="function")) -> MembersOut:
    """The tracks that are in some playlist of the user's — what the «+ / ✓» of a track row goes by. «Микс дня» is
    not counted: the Hub fills it, the user did not put the tracks there."""
    _liked, listed = await playlists.kept(s, user.id)
    return MembersOut(track_ids=sorted(listed))


async def _set_membership(s: AsyncSession, user: User, track_ids: list[int], add: list[str], remove: list[str]) -> None:
    if add and track_ids:
        await quotas.check_collection_quota(s, user, adding=len(track_ids))
    changed = []
    for pid in dict.fromkeys(add):
        p = await _own(s, user, pid, change=True)
        if await playlists.add(s, p, track_ids):
            changed.append(p)
    for pid in dict.fromkeys(remove):
        p = await _own(s, user, pid, change=True)
        if await playlists.remove_tracks(s, p, track_ids):
            changed.append(p)
    await _changed(s, *changed)


@router.post("/membership", response_model=list[PlaylistOfSongOut])
async def membership(body: PlaylistMembershipIn, user: User = Depends(current_user),
                     s: AsyncSession = Depends(get_session, scope="function")):
    """Put a track into some playlists and take it out of others, in one go (every place it has in a playlist it
    is taken out of)."""
    if not await known_tracks(s, [body.track_id]):
        raise HTTPException(404, "Хаб не знает этот трек")
    await _set_membership(s, user, [body.track_id], body.add, body.remove)
    return await of_track(body.track_id, user, s)


async def _of_tracks(s: AsyncSession, user: User, track_ids: list[int]) -> list[PlaylistOfSongsOut]:
    rows = await playlists.of_user(s, user.id)
    has = await playlists.having(s, user.id, track_ids, kinds=(playlists.USER,))
    return [PlaylistOfSongsOut(**o.model_dump(), count=len(has.get(p.id, ())))
            for p, o in zip(rows, await _outs(s, rows), strict=True)]


@router.post("/of-tracks", response_model=list[PlaylistOfSongsOut])
async def of_tracks(body: PlaylistSongsIn, user: User = Depends(current_user),
                    s: AsyncSession = Depends(get_session, scope="function")):
    """The user's playlists for several picked tracks: how many of them each has, the ones changed last first."""
    return await _of_tracks(s, user, await known_tracks(s, body.track_ids))


@router.post("/membership-many", response_model=list[PlaylistOfSongsOut])
async def membership_many(body: PlaylistMembershipManyIn, user: User = Depends(current_user),
                          s: AsyncSession = Depends(get_session, scope="function")):
    """Put several tracks into some playlists (the ones each lacks, in the order given) and take them all out of
    others."""
    ids = await known_tracks(s, body.track_ids)
    await _set_membership(s, user, ids, body.add, body.remove)
    return await _of_tracks(s, user, ids)


@router.post("", response_model=PlaylistOut)
async def create_playlist(body: PlaylistCreateIn, user: User = Depends(current_user),
                          s: AsyncSession = Depends(get_session, scope="function")):
    if not body.name.strip():
        raise HTTPException(400, "Введите название")
    p = await playlists.create(s, user.id, body.name)
    await _changed(s, p)
    return await _out(s, p)


class AddedOut(Schema):
    ok: bool = True
    added: int  # tracks that were not in it yet


@router.post("/{playlist_id}/add")
async def add(playlist_id: str, body: PlaylistAddIn, user: User = Depends(current_user),
              s: AsyncSession = Depends(get_session, scope="function")) -> AddedOut:
    p = await _own(s, user, playlist_id, change=True)
    ids = await known_tracks(s, body.track_ids)
    if not ids:
        raise HTTPException(400, "Хаб не знает эти треки")
    await quotas.check_collection_quota(s, user, adding=len(ids))
    added = await playlists.add(s, p, ids)
    await _changed(s, p)
    return AddedOut(added=len(added))


@router.get("/{playlist_id}/recommendations", response_model=PlaylistRecsOut)
async def recommendations(
    playlist_id: str,
    limit: int = Query(playlist_recs.DEFAULT_LIMIT, ge=1, le=30),
    refresh: bool = Query(False),
    exclude: list[str] | None = Query(default=None),
    user: User = Depends(current_user),
    s: AsyncSession = Depends(get_session, scope="function"),
) -> PlaylistRecsOut:
    """Recommended tracks based on what is already in this user playlist (empty playlist → empty list)."""
    p = await _own(s, user, playlist_id, change=True)
    batch = await playlist_recs.recommend(s, user, p.id, limit=limit, refresh=refresh, exclude=exclude)
    return PlaylistRecsOut(tracks=await track_outs(s, batch.tracks, user.id), has_more=batch.has_more)


@router.post("/{playlist_id}/recommendations/add", response_model=PlaylistRecAddOut)
async def add_recommendation(
    playlist_id: str,
    body: PlaylistRecAddIn,
    user: User = Depends(current_user),
    s: AsyncSession = Depends(get_session, scope="function"),
) -> PlaylistRecAddOut:
    """Add a recommended track (library or catalog-only) straight to the playlist."""
    p = await _own(s, user, playlist_id, change=True)
    await quotas.check_collection_quota(s, user, adding=1)
    track = await playlist_recs.resolve_track(s, user, p.id, body.ref)
    if track is None:
        raise HTTPException(404, "Трек не найден")
    added = await playlists.add(s, p, [track.id])
    await _changed(s, p)
    fp = fingerprint(track.artist, track.title) if track.artist and track.title else ""
    playlist_recs.mark_taken(user.id, p.id, body.ref, fp)
    return PlaylistRecAddOut(track_id=track.id, added=bool(added))


@router.post("/{playlist_id}/recommendations/hide", response_model=OkOut)
async def hide_recommendation(
    playlist_id: str,
    body: PlaylistRecHideIn,
    user: User = Depends(current_user),
    s: AsyncSession = Depends(get_session, scope="function"),
) -> OkOut:
    """Hide a recommendation so it is not suggested for this playlist again."""
    p = await _own(s, user, playlist_id, change=True)
    await playlist_recs.hide_track(s, user.id, p.id, ref=body.ref, artist=body.artist, title=body.title)
    await s.commit()
    return OkOut()


@router.get("/peaks/{track_id}", response_model=PlaylistPeaksOut)
async def playlist_track_peaks(
    track_id: int,
    user: User = Depends(current_user),
    s: AsyncSession = Depends(get_session, scope="function"),
) -> PlaylistPeaksOut:
    """160-bar normalized waveform envelope of a library track's main audio file for the Playlist Mix transition sheet."""
    file = await main_of(s, track_id)
    if file is None:
        return PlaylistPeaksOut(peaks=[], length=None)
    path = library_abs(file.path)
    if not await asyncio.to_thread(path.is_file):
        return PlaylistPeaksOut(peaks=[], length=None)
    length = await playlists.track_duration(s, track_id)
    return PlaylistPeaksOut(peaks=await upgrade.peaks(path, 160), length=length)


@router.get("/{playlist_id}", response_model=PlaylistPageOut)
async def get_playlist(playlist_id: str, request: Request, user: User = Depends(current_user),
                       s: AsyncSession = Depends(get_session, scope="function")):
    """The playlist and its tracks — as the database makes them of their kept cards (`cards.list_json`). Asked
    again unchanged (`If-None-Match`): 304, the list not made at all."""
    p = await _viewable(s, user, playlist_id)
    is_saved = False
    if p.user_id != user.id:
        is_saved = (await s.scalar(
            select(SavedPlaylist.playlist_id).where(
                SavedPlaylist.user_id == user.id, SavedPlaylist.playlist_id == p.id
            )
        )) is not None
    transitions = await playlists.transitions_of(s, p.id)
    head_obj = (await _out(s, p, viewer_id=user.id, saved=is_saved)).model_dump(mode="json")
    head_obj["transitions"] = transitions
    head = json.dumps(head_obj)
    tag = await cards.list_tag(s, p.id, user.id, head)
    kept = {"ETag": tag, "Cache-Control": "private, no-cache"}
    if cards.unchanged(request.headers.get("if-none-match"), tag):
        return Response(status_code=304, headers=kept)
    tracks = await cards.list_json(s, p.id, user.id)
    return Response(f'{head[:-1]},"tracks":{tracks}}}', media_type="application/json", headers=kept)


@router.put("/{playlist_id}/mix", response_model=PlaylistOut)
async def set_mix(
    playlist_id: str,
    body: PlaylistMixIn,
    user: User = Depends(current_user),
    s: AsyncSession = Depends(get_session, scope="function"),
) -> PlaylistOut:
    """Toggle Spotify-style BPM & harmonic key Mix transitions on a user playlist."""
    p = await _own(s, user, playlist_id, change=True)
    await playlists.set_mix_enabled(s, p, body.mix_enabled)
    await s.commit()
    _say(user.id, p.id)
    return await _out(s, p, viewer_id=user.id)


@router.put("/{playlist_id}/transitions/{track_id}", response_model=PlaylistTransitionOut)
async def set_transition(
    playlist_id: str,
    track_id: int,
    body: PlaylistTransitionIn,
    user: User = Depends(current_user),
    s: AsyncSession = Depends(get_session, scope="function"),
) -> PlaylistTransitionOut:
    """Save or reset the outgoing transition envelope & bar length after `track_id` in this playlist."""
    p = await _own(s, user, playlist_id, change=True)
    payload: dict[str, str | int] | None = (
        None if (body.preset == "auto" and body.bars == 4) else {"preset": body.preset, "bars": body.bars}
    )
    if not await playlists.set_item_transition(s, p, track_id, payload):
        raise HTTPException(404, "Трек не найден в плейлисте")
    await s.commit()
    _say(user.id, p.id)
    return PlaylistTransitionOut(preset=body.preset, bars=body.bars)


@router.put("/{playlist_id}/visibility", response_model=PlaylistOut)
async def set_visibility(playlist_id: str, body: PlaylistVisibilityIn, user: User = Depends(current_user),
                         s: AsyncSession = Depends(get_session, scope="function")):
    """Toggle whether a user playlist is visible on the user's public profile."""
    p = await _own(s, user, playlist_id, change=True)
    p.is_public = bool(body.is_public)
    await s.commit()
    _say(user.id, p.id)
    return await _out(s, p, viewer_id=user.id)


@router.post("/{playlist_id}/save", response_model=OkOut)
async def save_playlist(playlist_id: str, user: User = Depends(current_user),
                        s: AsyncSession = Depends(get_session, scope="function")) -> OkOut:
    """Save another user's public playlist into your own sidebar/library (read-only)."""
    p = await _viewable(s, user, playlist_id)
    if p.user_id == user.id:
        raise HTTPException(400, "Это ваш собственный плейлист")
    await s.execute(
        pg_insert(SavedPlaylist).values(user_id=user.id, playlist_id=p.id).on_conflict_do_nothing()
    )
    await s.commit()
    _say(user.id, p.id)
    return OkOut()


@router.delete("/{playlist_id}/save", response_model=OkOut)
async def unsave_playlist(playlist_id: str, user: User = Depends(current_user),
                          s: AsyncSession = Depends(get_session, scope="function")) -> OkOut:
    pid = _id(playlist_id)
    await s.execute(
        sa_delete(SavedPlaylist).where(SavedPlaylist.user_id == user.id, SavedPlaylist.playlist_id == pid)
    )
    await s.commit()
    _say(user.id, pid)
    return OkOut()


class PlaylistOrderIn(Schema):
    previous: list[int]
    track_ids: list[int]


@router.put("/{playlist_id}/order")
async def reorder(playlist_id: str, body: PlaylistOrderIn, user: User = Depends(current_user),
                  s: AsyncSession = Depends(get_session, scope="function")) -> OkOut:
    p = await _own(s, user, playlist_id, change=True)
    await playlists.lock(s, p.id)
    items = {item.track_id: item.id for item, _ in await playlists.items(s, p.id)}
    if list(items) != body.previous:
        raise HTTPException(409, "Плейлист уже изменился. Обновите список и повторите.")
    if len(body.track_ids) != len(items) or set(body.track_ids) != items.keys():
        raise HTTPException(422, "Порядок должен включать каждый трек ровно один раз")
    await playlists.reorder(s, p, [items[t] for t in body.track_ids])
    await _changed(s, p)
    return OkOut()


@router.post("/{playlist_id}/remove")
async def remove(playlist_id: str, body: PlaylistRemoveIn, user: User = Depends(current_user),
                 s: AsyncSession = Depends(get_session, scope="function")) -> OkOut:
    """Takes these tracks out (a playlist holds a track once: the track is its place)."""
    p = await _own(s, user, playlist_id, change=True)
    await playlists.remove_tracks(s, p, body.track_ids)
    await _changed(s, p)
    return OkOut()


@router.delete("/{playlist_id}")
async def delete(playlist_id: str, user: User = Depends(current_user),
                 s: AsyncSession = Depends(get_session, scope="function")) -> OkOut:
    p = await _own(s, user, playlist_id, change=True)
    nd_id, gone = p.nd_playlist_id, p.id
    await s.delete(p)  # its places and its picture go with it
    await s.commit()
    _say(user.id, gone)
    await drop_mirror(user, nd_id)
    return OkOut()


@router.put("/{playlist_id}", response_model=PlaylistOut)
async def rename(playlist_id: str, body: PlaylistRenameIn, user: User = Depends(current_user),
                 s: AsyncSession = Depends(get_session, scope="function")):
    name = " ".join(body.name.split())
    if not name:
        raise HTTPException(400, "Введите название")
    p = await _own(s, user, playlist_id, change=True)
    p.name = name[:200]
    await _changed(s, p)
    return await _out(s, p)


def _square_jpeg(data: bytes) -> bytes:
    im = ImageOps.exif_transpose(Image.open(io.BytesIO(data))).convert("RGB")
    side = min(im.size)
    left, top = (im.width - side) // 2, (im.height - side) // 2
    im = im.crop((left, top, left + side, top + side))
    if side > COVER_PX:
        im = im.resize((COVER_PX, COVER_PX), Image.LANCZOS)
    out = io.BytesIO()
    im.save(out, "JPEG", quality=88)
    return out.getvalue()


@router.put("/{playlist_id}/cover", response_model=PlaylistOut)
async def put_cover(playlist_id: str, file: UploadFile = File(...), user: User = Depends(current_user),
                    s: AsyncSession = Depends(get_session, scope="function")):
    """The user's own picture for the playlist: cut to a square, kept in the Hub."""
    p = await _own(s, user, playlist_id, change=True)
    data = await file.read()
    if len(data) > COVER_MAX_BYTES:
        raise HTTPException(413, "Картинка слишком большая")
    try:
        image = await asyncio.to_thread(_square_jpeg, data)
    except (OSError, ValueError, Image.DecompressionBombError) as e:
        raise HTTPException(400, "Не удалось прочитать картинку — нужен JPEG, PNG или WebP") from e
    row = await s.get(PlaylistCover, p.id)
    if row is None:
        row = PlaylistCover(playlist_id=p.id, image=image, key="")
        s.add(row)
    row.image, row.key = image, uuid.uuid4().hex[:12]
    await s.commit()
    _say(user.id, p.id)
    return await _out(s, p)


@router.delete("/{playlist_id}/cover", response_model=PlaylistOut)
async def drop_cover(playlist_id: str, user: User = Depends(current_user),
                     s: AsyncSession = Depends(get_session, scope="function")):
    """Back to the picture Navidrome makes of the playlist's albums."""
    p = await _own(s, user, playlist_id, change=True)
    row = await s.get(PlaylistCover, p.id)
    if row is not None:
        await s.delete(row)
        await s.commit()
        _say(user.id, p.id)
    return await _out(s, p)


_COLLAGE_CACHE: dict[tuple[tuple[str, ...], int], bytes] = {}
_COLLAGE_CACHE_MAX = 128
_collage_jpeg = telegram_share.collage_jpeg


@router.get("/{playlist_id}/cover", response_class=Response)
async def get_cover(playlist_id: str, user: User = Depends(current_user),
                    s: AsyncSession = Depends(get_session, scope="function")):
    p = await _viewable(s, user, playlist_id)
    row = await s.get(PlaylistCover, p.id)
    if row is None:
        raise HTTPException(404, "У плейлиста нет своей обложки")
    return Response(row.image, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=31536000, immutable"})


@router.get("/{playlist_id}/collage", response_class=Response)
async def get_collage(playlist_id: str, size: int = 300, user: User = Depends(current_user),
                      s: AsyncSession = Depends(get_session, scope="function")):
    """2x2 collage built from catalog track covers for playlists without downloaded files in Navidrome."""
    p = await _viewable(s, user, playlist_id)
    px = max(48, min(size, COVER_PX))
    urls = await playlists.collage_cover_urls(s, p.id, limit=4)
    if not urls:
        raise HTTPException(404, "У треков плейлиста нет обложек")
    cache_key = (tuple(urls), px)
    if cached_img := _COLLAGE_CACHE.get(cache_key):
        return Response(cached_img, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=86400"})

    async def fetch_one(client, url: str) -> bytes | None:
        try:
            r = await client.get(url)
            r.raise_for_status()
            return r.content if len(r.content) <= COVER_MAX_BYTES else None
        except (*EXTERNAL_ERRORS, ValueError) as e:
            log.debug("playlist collage: cover fetch failed for %s: %r", url, e)
            return None

    async with make_client(timeout=12) as client:
        got = await asyncio.gather(*(fetch_one(client, u) for u in urls))
    raws = [b for b in got if b]
    if not raws:
        raise HTTPException(404, "Не удалось загрузить обложки плейлиста")
    try:
        image = await asyncio.to_thread(_collage_jpeg, raws, px)
    except ValueError as e:
        raise HTTPException(404, "Не удалось собрать обложку плейлиста") from e
    if len(_COLLAGE_CACHE) >= _COLLAGE_CACHE_MAX:
        _COLLAGE_CACHE.pop(next(iter(_COLLAGE_CACHE)))
    _COLLAGE_CACHE[cache_key] = image
    return Response(image, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=86400"})
