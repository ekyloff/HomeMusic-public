"""The catalog as the apps see it, with what of it the library owns: a track, a release, an artist's page, a
discography — put together by `app.catalog` and `app.library.owned`, sent by the routers."""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from app.catalog.models import CatalogAlbum, CatalogArtist, CatalogTrack
from app.schema import Schema

OwnedStatus = Literal["full", "partial", "none"]


class FileOut(Schema):
    """The file a track of the library plays from, as a list and the player say it: where it came from (a provider;
    "upload"), what it is (mp3, flac, opus…), its bitrate, and what it sounds like when that is less than it says
    (`library.probe.sounds_like`)."""

    source: str | None = None
    codec: str | None = None
    bitrate_kbps: int | None = None
    sounds_like_kbps: int | None = None
    uid: str | None = None  # which file it is: a file put in its place (another one picked, an upgrade) has another
    loudness_lufs: float | None = None
    sample_peak: float | None = None
    music_start_ms: int | None = None
    music_end_ms: int | None = None
    bpm: int | None = None
    musical_key: str | None = None


class StepCandidateOut(Schema):
    """The file a line of a download's journal is about."""

    artist: str
    title: str
    provider: str
    bitrate_kbps: int | None = None
    duration_s: int | None = None
    page_url: str


class DownloadStepOut(Schema):
    """A line of a download's journal (`jobs.downloads.step`): what happened, and the file it is about."""

    t: str  # ISO time, as written
    kind: Literal["info", "ok", "warn", "bad"]
    text: str
    failed_provider: str | None = None
    cand: StepCandidateOut | None = None


class TrackOut(CatalogTrack):
    owned: bool = False
    versions: int = 0  # how many recordings the song it is has here, itself among them (0: it is nobody's version)
    file: FileOut | None = None  # an owned track: its file
    library_track_id: int | None = None
    release_id: int | None = None
    hub_artist_id: int | None = None
    hub_artist_ids: list[int | None] = []
    nd_song_id: str | None = None
    downloading: bool = False  # a download of it is under way (not counting the Hub's own quiet ones)
    # known by its name alone: no file and no record of the catalog — nothing to play until it is given a file
    unknown: bool = False
    unavailable: bool = False  # a catalog track whose latest completed search yielded no playable recording
    # in a list: when the track was added to it (a playlist, the likes); else when it came into the library
    added_at: datetime | None = None


class ServiceLinkOut(Schema):
    """A page of a music service: the release there."""

    service: str  # deezer / yandex
    url: str


class AlbumOut(CatalogAlbum):
    catalog_unlisted: bool = False
    edition_count: int = 1
    owned_status: OwnedStatus = "none"
    library_album_id: int | None = None
    release_id: int | None = None
    hub_artist_id: int | None = None
    hub_artist_ids: list[int | None] = []
    owned_count: int = 0
    tracks: list[TrackOut] | None = None  # type: ignore[assignment]
    # where the release can be opened: its own catalog, and another that has the same release (its own page only)
    links: list[ServiceLinkOut] = []
    found_in: list[str] = []  # catalogs whose records were combined into this search or discography result


class ArtistSourceOut(Schema):
    """A place an artist is known in, as that place shows them: a record of a catalog (one artist may have several)."""

    service: str  # deezer / catalog
    ref: str | None = None  # the catalog's record
    name: str  # what they are called there
    picture_url: str | None = None
    followers: int | None = None
    listeners: int | None = None
    monthly_listeners: int | None = None
    releases: int | None = None
    url: str | None = None  # their page there


class ArtistPageOut(Schema):
    artist: CatalogArtist
    top_tracks: list[TrackOut] = []
    albums: list[AlbumOut] = []
    singles: list[AlbumOut] = []
    compilations: list[AlbumOut] = []
    excluded: int = 0  # releases said to be a namesake's: not among these
    banner_url: str | None = None  # the wide picture over the page (None: there is none — the round photo then)
    top_track_sources: list[str] = []  # the ranking source for each displayed track, in list order
    # the catalog's records the page is drawn of — one artist may have several
    profiles: list[str] = []
    sources: list[ArtistSourceOut] = []  # each of them, and Last.fm, as they show the artist


class DiscographyOut(Schema):
    """Everything an artist released, newest first, each release with its tracks: the page shows it by releases and
    searches all of it at once."""

    artist: CatalogArtist
    albums: list[AlbumOut] = []
    excluded: int = 0  # releases said to be a namesake's: not among `albums`
    profiles: list[str] = []  # as `ArtistPageOut.profiles`
    spotify_partial: bool = False
    spotify_pending: bool = False
    refreshing: bool = False
    observed_at: datetime | None = None


class ArtistTracksOut(Schema):
    """Deduplicated playable tracks across an artist's albums, singles, and EPs (no compilations)."""

    artist_id: int | None = None
    tracks: list[TrackOut] = []
    complete: bool = True
    refreshing: bool = False
