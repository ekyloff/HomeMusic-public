"""Playlists: the user's own, and which of them a song is in."""

from __future__ import annotations

from typing import Literal

from pydantic import Field

from app.api.schemas.wave import WaveTrackOut
from app.schema import Schema


class PlaylistOwnerOut(Schema):
    id: int
    name: str


class PlaylistOut(Schema):
    id: str
    name: str
    song_count: int = 0  # the tracks the library has a file of
    pending_count: int = 0  # the playlist's tracks it has no file of yet
    editable: bool = True  # the user's own: renamed, given a picture, deleted («Микс дня» is the Hub's: not)
    duration_s: int = 0
    cover_art: str | None = None
    # the playlist's picture: the user's own, else the one Navidrome makes of its albums (add `&size=`)
    cover_url: str | None = None
    kind: str = "user"  # user: somebody's own; mix: «Микс дня», the Hub's
    # who made it, as an album's artists are named: a list, for a playlist made together; none: the Hub's
    owners: list[PlaylistOwnerOut] = []
    is_public: bool = True
    mix_enabled: bool = False
    saved: bool = False  # another user's public playlist saved into the viewer's library
    owner_id: int | None = None
    owner_name: str | None = None


class PlaylistVisibilityIn(Schema):
    is_public: bool


class PlaylistRenameIn(Schema):
    name: str = Field(min_length=1, max_length=200)


class PlaylistOfSongOut(PlaylistOut):
    has: bool = False  # the song is in this playlist


class PlaylistMembershipIn(Schema):
    track_id: int
    add: list[str] = Field(default_factory=list, max_length=100)  # playlists to put the song into
    remove: list[str] = Field(default_factory=list, max_length=100)  # ... and to take it out of


class PlaylistOfSongsOut(PlaylistOut):
    count: int = 0  # how many of the asked songs are in this playlist


class PlaylistSongsIn(Schema):
    track_ids: list[int] = Field(min_length=1, max_length=1000)


class PlaylistMembershipManyIn(PlaylistSongsIn):
    add: list[str] = Field(default_factory=list, max_length=100)  # playlists to put the songs into (the missing ones)
    remove: list[str] = Field(default_factory=list, max_length=100)  # ... and to take them all out of


class PlaylistCreateIn(Schema):
    name: str


class PlaylistRemoveIn(Schema):
    track_ids: list[int] = Field(min_length=1, max_length=500)  # the Hub's tracks to take out


class PlaylistRecsOut(Schema):
    tracks: list[WaveTrackOut] = []
    has_more: bool = False


class PlaylistRecAddIn(Schema):
    ref: str = Field(min_length=1, max_length=64)


class PlaylistRecAddOut(Schema):
    ok: bool = True
    track_id: int
    added: bool


class PlaylistRecHideIn(Schema):
    ref: str = Field(min_length=1, max_length=64)
    artist: str = Field(default="", max_length=256)
    title: str = Field(default="", max_length=256)


MixPresetKind = Literal["auto", "fade", "rise", "beat"]
MixBarsCount = Literal[2, 4, 8]


class PlaylistMixIn(Schema):
    mix_enabled: bool


class PlaylistTransitionIn(Schema):
    preset: MixPresetKind = "auto"
    bars: MixBarsCount = 4


class PlaylistTransitionOut(Schema):
    preset: MixPresetKind = "auto"
    bars: MixBarsCount = 4


class PlaylistPeaksOut(Schema):
    peaks: list[int] = []
    length: float | None = None
