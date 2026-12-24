"""The Navidrome library as the player sees it (the PWA in a browser, app/api/py)."""

from __future__ import annotations

from pydantic import Field

from app.api.schemas.playlists import PlaylistOut, PlaylistTransitionOut
from app.library.schemas import NdSongOut
from app.schema import Schema


class FileRowOut(NdSongOut):
    """A track of «Все файлы»: the track as any list shows it (`added_at` — when its file came), and what the page
    sorts it out by."""

    added_by: str | None = None  # who brought it (None: nobody the Hub knows — a file found in the folder)
    mine: bool = False  # the asker brought it
    kept: bool = False  # it is in the asker's «Любимое» or in a playlist of theirs
    no_album: bool = False


class NdAlbumOut(Schema):
    id: str
    title: str
    artist: str
    artist_id: str | None = None
    year: int | None = None
    song_count: int = 0
    duration_s: int = 0
    cover_url: str | None = None
    library_album_id: int | None = None
    release_id: int | None = None
    starred: bool = False
    tracks: list[NdSongOut] | None = None


class NdArtistOut(Schema):
    id: str
    name: str
    album_count: int = 0
    cover_url: str | None = None
    starred: bool = False


class NdArtistPageOut(Schema):
    artist: NdArtistOut
    hub_artist_id: int | None = None
    albums: list[NdAlbumOut] = []
    # the same artist in the catalog — by what the Hub knows of their tracks, else by the very name: their page is
    # the catalog's then
    catalog_ref: str | None = None
    # their tracks in the library (also where they are credited on somebody's album): the page of an artist the
    # catalog does not know is drawn of these
    tracks: list[NdSongOut] = []


class NdLikedOut(Schema):
    songs: list[NdSongOut] = []
    albums: list[NdAlbumOut] = []
    artists: list[NdArtistOut] = []


class LikedArtistOut(Schema):
    artist_id: int
    artist_name: str
    count: int
    songs: list[NdSongOut] = []


class NdHomeOut(Schema):
    recent: list[NdAlbumOut] = []
    frequent: list[NdAlbumOut] = []
    newest: list[NdAlbumOut] = []
    starred: list[NdAlbumOut] = []
    radio: list[NdArtistOut] = []  # artists for «Радиостанции»: liked ones first


class PlaylistPageOut(PlaylistOut):
    tracks: list[NdSongOut] = []  # every track in its place; one without a file has `owned` false
    transitions: dict[str, PlaylistTransitionOut] = {}


class PlaylistAddIn(Schema):
    track_ids: list[int] = Field(min_length=1, max_length=50_000)  # all of «Любимое» picked, as many as it has
