"""«Моя волна»: its seed, its next tracks."""

from __future__ import annotations

from typing import Annotated, Any

from pydantic import Field, field_validator, model_validator

from app.api.schemas.listening import MixMode, PlayEventsOut
from app.catalog.schemas import TrackOut
from app.mixes.wave_tags import validate_tag_filter
from app.models.tags import TagMark
from app.play_events import ORIGIN_PATTERN
from app.schema import Schema


class WaveSeedIn(Schema):
    """What a wave starts from: a catalog track, a known search file, a library song, an artist, or a finished list."""

    ref: str | None = Field(default=None, max_length=64)  # "dz:…", "nd:<song>" or "file:<provider>:<id>"
    nd_song_id: str | None = Field(default=None, max_length=64)
    artist_ref: str | None = Field(default=None, max_length=64)  # "dz:…"
    nd_artist_id: str | None = Field(default=None, max_length=64)  # a Navidrome artist (the app's «Радиостанции»)
    tracks: list[Annotated[str, Field(max_length=64)]] | None = Field(default=None, max_length=30)
    exclude: list[Annotated[str, Field(max_length=64)]] | None = Field(default=None, max_length=200)
    playlist_id: int | None = None
    title: str | None = Field(default=None, max_length=200)

    by_artist: bool = False  # resolve the artist of the supplied track

    @model_validator(mode="after")
    def _names_one(self) -> WaveSeedIn:
        if not (
            self.ref or self.nd_song_id or self.artist_ref or self.nd_artist_id
            or self.tracks or self.playlist_id is not None
        ):
            raise ValueError("ref, nd_song_id, artist_ref, nd_artist_id, tracks or playlist_id is required")
        return self


class WaveStartIn(Schema):
    seed: WaveSeedIn | None = None  # none: the user's own wave, from the taste profile
    mode: MixMode | None = None  # the familiar share, as a mix's; none — the user's mix mode
    autoplay: bool = False  # continuous playback after a finite list ends: never auto-downloads finished tracks
    # analytics only: where it was started (`home_card`, `track_menu`... `restart`), the client
    # ("pwa", "pwa-app", "app/<version>"), the session the app makes again after a 404
    origin: str | None = Field(default=None, max_length=32, pattern=ORIGIN_PATTERN)
    client: str | None = Field(default=None, min_length=1, max_length=32)
    restart_of: str | None = Field(default=None, max_length=32)
    tag_filter: dict[str, TagMark] | None = None

    @field_validator("tag_filter")
    @classmethod
    def _check_tag_filter(cls, value: dict[str, TagMark] | None) -> dict[str, TagMark] | None:
        return validate_tag_filter(value) if value is not None else None


class WaveNextIn(Schema):
    # the events since the previous call (`PlayEventIn` each, validated one by one); stored with context wave:<id>
    played: list[Any] = Field(default_factory=list, max_length=500)
    # refs (as `tracks[].ref`) of the wave's tracks the client still has ahead, not started: the answer replaces them
    queued: list[str] = Field(default_factory=list, max_length=50)
    # optional live mode switch: updates the active wave session immediately before picking the next batch
    mode: MixMode | None = None
    # optional live TagMark chips (`genre:<name>` / `mood:<name>` -> `yes` / `no`); `{}` clears all chips
    tag_filter: dict[str, TagMark] | None = None

    @field_validator("tag_filter")
    @classmethod
    def _check_tag_filter(cls, value: dict[str, TagMark] | None) -> dict[str, TagMark] | None:
        return validate_tag_filter(value) if value is not None else None


class WaveReserveIn(Schema):
    limit: int = Field(ge=1, le=100)
    exclude: list[Annotated[str, Field(max_length=512)]] = Field(default_factory=list, max_length=1500)
    session_id: str | None = Field(default=None, max_length=32)


class WaveTrackOut(TrackOut):
    """A track of the wave: the catalog track (`ref` "dz:…"; a song only the library has — `source` "nd", `ref`
    "nd:<song>") with the library state: `owned` + `nd_song_id` — play the library song, else stream `ref` from the
    Hub (`/api/listen/stream`). A search file seed keeps `source="file"` and its exact `file:…` ref."""

    generator: str  # seed/session_radio/ytm_radio/favorites/...
    generator_title: str
    familiar: bool
    sim: float | None = None


class WaveSeedOut(Schema):
    """What a wave started from: a track (`ref`, `title`), an artist (`artist_ref` / `nd_artist_id`), or a finished list."""

    ref: str | None = None
    nd_song_id: str | None = None
    title: str | None = None
    artist: str | None = None
    artist_ref: str | None = None
    nd_artist_id: str | None = None


class WaveOut(Schema):
    session_id: str
    title: str  # «Моя волна», «Волна по треку «…»», «Волна: <артист>»
    mode: MixMode
    seed: WaveSeedOut | None = None  # null: «Моя волна»
    tracks: list[WaveTrackOut] = []  # the next ones (up to 5): they replace the client's `queued`
    pending: bool = False  # sources still answer: the pool grows (an empty `tracks` — ask again in a few seconds)
    recorded: PlayEventsOut | None = None  # what became of `played` (next only)
    tag_filter: dict[str, TagMark] = Field(default_factory=dict)
