"""«Поделиться ссылкой»: a track on the music services the Hub knows its id of (app/links.py)."""

from __future__ import annotations

import asyncio
import logging

from fastapi import APIRouter, Depends, Query
from pydantic import Field
from sqlalchemy.ext.asyncio import AsyncSession

from app import links
from app.auth import current_user
from app.catalog.models import CatalogNotFound, split_ref
from app.catalog.spotify import ID as SPOTIFY_ID
from app.catalog.spotify import expand
from app.db import get_session, session_scope
from app.errors import EXTERNAL_ERRORS
from app.lyrics.service import track_of
from app.models.accounts import User
from app.models.library import Track
from app.models.playlists import Playlist
from app.schema import Schema
from app.services import svc

router = APIRouter(prefix="/api/links", tags=["links"])
log = logging.getLogger(__name__)
_audience_gate = asyncio.Semaphore(6)


class LinkOut(Schema):
    service: str  # spotify/yandex/ytm/deezer/youtube/soundcloud
    title: str
    url: str


class LinksOut(Schema):
    links: list[LinkOut] = []
    homemusic: str | None = None  # opens in the HomeMusic of whoever follows it (`links.open_url`)


class OpenOut(Schema):
    """What a «HomeMusic» link turned out to be here."""
    nd_song_id: str | None = None  # in the library: play it
    ref: str | None = None  # not in the library, but in the catalog
    album_ref: str | None = None  # … on this album's page
    title: str | None = None
    artist: str | None = None
    query: str | None = None  # all there is to go by: search for it
    artist_ref: str | None = None
    playlist_id: str | None = None
    hub_playlist_id: str | None = None
    nd_album_id: str | None = None


class AudienceTrackIn(Schema):
    ref: str = Field(min_length=3, max_length=280, pattern=r"^[a-z]+:.+$")
    nd_song_id: str | None = Field(None, max_length=128)
    library_track_id: int | None = Field(None, gt=0)
    spotify_id: str | None = Field(None, max_length=128)
    artist: str = Field(max_length=512)
    title: str = Field(max_length=512)


class AudienceIn(Schema):
    tracks: list[AudienceTrackIn] = Field(max_length=16)


class AudienceOut(Schema):
    spotify_plays: int | None = None


@router.get("", response_model=LinksOut)
async def get(nd_song_id: str | None = None, ref: str | None = None, user: User = Depends(current_user),
              s: AsyncSession = Depends(get_session, scope="function")):
    track = await track_of(s, nd_song_id=nd_song_id, ref=ref)
    if track is not None:
        out = await links.of_track(s, track)
        await s.commit()
        return out
    if ref:  # a catalog track that is not in the library: its catalog id is all there is
        src, id_ = split_ref(ref)
        ids = {"deezer": id_} if src == "dz" else {}
        if spotify := await links.spotify_id(s, ref=ref):
            ids["spotify"] = spotify
        return links.of_ids(ids)
    return LinksOut()


class SpotifyPlaysOut(Schema):
    spotify_id: str | None
    spotify_plays: int | None


@router.get("/spotify-track")
async def spotify_track(nd_song_id: str | None = None, ref: str | None = None, user: User = Depends(current_user),
                        s: AsyncSession = Depends(get_session, scope="function")) -> SpotifyPlaysOut:
    track = await track_of(s, nd_song_id=nd_song_id, ref=ref)
    id_ = await links.spotify_id(s, track=track, ref=ref)
    await s.commit()
    if id_ and svc.spotify is not None:
        try:
            return SpotifyPlaysOut(spotify_plays=(await svc.spotify.track(id_)).spotify_plays, spotify_id=id_)
        except (CatalogNotFound, *EXTERNAL_ERRORS, TypeError, ValueError, KeyError) as error:
            log.info("Spotify track %s plays unavailable: %r", id_, error)
    return SpotifyPlaysOut(spotify_plays=None, spotify_id=id_)


async def _spotify_audience(track: AudienceTrackIn) -> int | None:
    if svc.spotify is None:
        return None
    external = track.spotify_id
    if not external or not SPOTIFY_ID.fullmatch(external):
        async with session_scope() as s:
            local = await s.get(Track, track.library_track_id) if track.library_track_id else None
            local = local or await track_of(s, nd_song_id=track.nd_song_id, ref=track.ref)
            external = await links.spotify_id(s, track=local, ref=track.ref)
    if external and SPOTIFY_ID.fullmatch(external):
        return (await svc.spotify.track(external)).spotify_plays
    return None


@router.post("/track-audience", response_model=list[AudienceOut])
async def track_audience(body: AudienceIn, user: User = Depends(current_user)):
    """How many plays Spotify counts of the rows the listener can see (the ones not known yet)."""
    async def read(track: AudienceTrackIn) -> AudienceOut:
        try:
            async with _audience_gate, asyncio.timeout(14):
                return AudienceOut(spotify_plays=await _spotify_audience(track))
        except (CatalogNotFound, *EXTERNAL_ERRORS, TypeError, ValueError, KeyError) as error:
            log.debug("Spotify plays of %s unavailable: %r", track.ref, error)
            return AudienceOut()

    return await asyncio.gather(*(read(track) for track in body.tracks))


@router.get("/open", response_model=OpenOut)
async def open_link(dz: str | None = Query(None, pattern=r"^\d{1,20}$"), isrc: str | None = Query(None, max_length=20),
                    sp: str | None = Query(None, max_length=40), a: str | None = Query(None, max_length=300),
                    t: str | None = Query(None, max_length=300), url: str | None = Query(None, max_length=2048),
                    pl: str | None = Query(None, pattern=r"^\d{1,18}$"),
                    album: str | None = Query(None, pattern=r"^(\d{1,18}|(lib|dz|sp|ym|am):[A-Za-z0-9_-]{1,96})$"),
                    nd_album: str | None = Query(None, pattern=r"^[A-Za-z0-9_-]{1,96}$"),
                    user: User = Depends(current_user),
                    s: AsyncSession = Depends(get_session, scope="function")):
    """A «HomeMusic» link someone shared, opened here: a Hub playlist, an album, a track in this library, else in the
    catalog, else the words to search by."""

    if pl:
        p = await s.get(Playlist, int(pl))
        if p is not None and p.kind == "user" and (p.user_id == user.id or p.is_public):
            return OpenOut(hub_playlist_id=str(p.id), title=p.name)
        return OpenOut()

    if album:
        return OpenOut(album_ref=album)

    if nd_album:
        return OpenOut(nd_album_id=nd_album)

    if url:
        try:
            resource = await expand(url)
        except (*EXTERNAL_ERRORS, ValueError) as error:
            log.info("Spotify link couldn't be expanded: %r", error)
            resource = None
        if not resource:
            return OpenOut()
        kind, id_ = resource
        if kind == "artist":
            return OpenOut(artist_ref=f"sp:{id_}")
        if kind == "album":
            return OpenOut(album_ref=f"sp:{id_}")
        if kind == "playlist":
            return OpenOut(playlist_id=id_)
        sp = id_

    track = await links.find(s, deezer=dz, isrc=isrc, spotify=sp, artist=a, title=t)
    if track is not None:
        return OpenOut(nd_song_id=track.nd_song_id, title=track.title, artist=track.artist)
    query = " ".join(x.strip() for x in (a, t) if x and x.strip()) or None
    found = None
    try:
        if sp and svc.spotify is not None:
            found = await svc.spotify.track(sp)
        elif dz and svc.deezer is not None:
            found = await svc.deezer.get_track(dz)
        elif isrc and svc.deezer is not None:
            found = await svc.deezer.get_track_by_isrc(isrc)
    except (CatalogNotFound, *EXTERNAL_ERRORS, TypeError, ValueError, KeyError) as e:  # the catalog is away or has no such track: the names are still there
        log.info("open link: catalog track %s not read: %r", dz or isrc, e)
    if found is not None:
        return OpenOut(ref=found.ref, album_ref=found.album_ref, title=found.title, artist=found.artist,
                       query=query or f"{found.artist} {found.title}")
    return OpenOut(title=t, artist=a, query=query)
