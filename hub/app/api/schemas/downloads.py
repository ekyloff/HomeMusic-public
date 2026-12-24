"""Downloads and listening before a file is kept: what is asked for, how it goes."""

from __future__ import annotations

from typing import Literal

from pydantic import Field

from app.schema import Schema


class ListenOut(Schema):
    """What plays for a catalog track before it is downloaded (GET /api/listen)."""

    ref: str
    kind: Literal["full", "library"]  # the file a download would pick / own file
    artist: str
    title: str
    duration_s: int | None = None
    provider: str | None = None  # hitmoz / hitmos_fm / ytdlp for "full"
    bitrate_kbps: int | None = None
    # the file that plays, as the player says it: where it came from (a provider; "upload"), what it is (mp3, flac,
    # opus…), and what it sounds like when that is less than it says (`library.probe.sounds_like`)
    source: str | None = None
    codec: str | None = None
    sounds_like_kbps: int | None = None
    file_uid: str | None = None  # an own file: which one (`FileOut.uid`)
    audio_ref: str | None = None
    page_url: str | None = None
    nd_song_id: str | None = None  # "library": the Navidrome song (♥, the app's player)
    track_id: int | None = None  # the Hub's track, if the Hub knows the song (tags, playlists)
    loudness_lufs: float | None = None
    sample_peak: float | None = None
    music_start_ms: int | None = None
    music_end_ms: int | None = None
    bpm: int | None = None
    musical_key: str | None = None
    stream_url: str  # audio with Range support, same session cookie


class ListenPrefetchIn(Schema):
    """Catalog tracks on the user's screen, top first (POST /api/listen/prefetch); replaces the previous list."""

    refs: list[str] = Field(default_factory=list, max_length=100)


class ListenPrefetchOut(Schema):
    queued: int  # tracks whose file is not picked yet and will be, in this order


class DownloadGroupIn(Schema):
    group: str = Field(min_length=1, max_length=40)


class DownloadIdsIn(Schema):
    ids: list[int] = Field(min_length=1, max_length=5000)


class RetryIn(Schema):
    candidate_index: int | None = None
    candidate_ref: str | None = Field(default=None, max_length=300)
    url: str | None = None  # hitmoz/hitmos.fm song page or a YouTube link


class DownloadLinkIn(Schema):
    url: str = Field(min_length=1)
