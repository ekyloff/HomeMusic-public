"""The library: albums, tracks, their files and what is known of them (covers, links, names, songs), the journal of edits."""

from __future__ import annotations

from datetime import date, datetime
from typing import Any, Literal

from sqlalchemy import (
    JSON,
    BigInteger,
    Boolean,
    CheckConstraint,
    Date,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    String,
    Text,
    UniqueConstraint,
    column,
    event,
    select,
    text,
)
from sqlalchemy.dialects.postgresql import ARRAY, JSONB
from sqlalchemy.orm import Mapped, column_property, mapped_column, relationship

from app.matching.normalize import normalize_title
from app.matching.search_keys import album_search_folded, album_split_key, fold_text, track_search_folded
from app.models.base import Base, utcnow

FileEventKind = Literal["added", "main", "trashed", "restored", "lost"]  # a line of a track's files' journal
EntityType = Literal["track", "album", "artist"]
EventCategory = Literal["birth", "meta", "file", "cover", "tags", "lyrics", "link", "merge"]
ActorKind = Literal["user", "ai", "rule", "system"]


class Album(Base):
    """Album as the Hub manages it. `uid` is written into files as HOMEMUSIC_ALBUM_ID (Navidrome album PID)."""

    __tablename__ = "albums"
    __table_args__ = (
        Index("ix_albums_search_folded_trgm", "search_folded", postgresql_using="gin", postgresql_ops={"search_folded": "gin_trgm_ops"}),
        Index("ix_albums_split_key", "split_key"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    uid: Mapped[str] = mapped_column(String(36), unique=True)
    title: Mapped[str] = mapped_column(String(512))
    album_artist: Mapped[str] = mapped_column(String(512))
    year: Mapped[int | None] = mapped_column(Integer)
    release_type: Mapped[str | None] = mapped_column(String(32))  # album/single/ep/compilation
    deezer_album_id: Mapped[str | None] = mapped_column(String(32), index=True)
    upc: Mapped[str | None] = mapped_column(String(32))
    genre: Mapped[str | None] = mapped_column(String(128))
    cover_path: Mapped[str | None] = mapped_column(String(1024))  # relative to library/, cover.jpg in album dir
    created_by: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow, onupdate=utcnow)
    search_folded: Mapped[str] = mapped_column(Text, default="", server_default="")
    split_key: Mapped[str | None] = mapped_column(Text)


class AlbumName(Base):
    __tablename__ = "album_names"
    __table_args__ = (
        UniqueConstraint("album_id", "key", name="uq_album_names"),
        Index("ix_album_names_folded_trgm", "folded", postgresql_using="gin", postgresql_ops={"folded": "gin_trgm_ops"}),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    album_id: Mapped[int] = mapped_column(ForeignKey("albums.id", ondelete="CASCADE"))
    name: Mapped[str] = mapped_column(String(512))
    key: Mapped[str] = mapped_column(String(512))
    folded: Mapped[str] = mapped_column(Text, default="", server_default="")
    source: Mapped[str] = mapped_column(String(16), default="manual")


class Track(Base):
    """A song the Hub knows (ARCHITECTURE.md). It can have zero or more `TrackFile` rows. The main file plays."""

    __tablename__ = "tracks"
    __table_args__ = (
        Index("ix_tracks_fingerprint", "fingerprint"),
        Index("ix_tracks_song_key", "song_key"),
        Index("ix_tracks_duration_s", "duration_s"),
        Index("ix_tracks_search_folded_trgm", "search_folded", postgresql_using="gin", postgresql_ops={"search_folded": "gin_trgm_ops"}),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    album_id: Mapped[int | None] = mapped_column(ForeignKey("albums.id", ondelete="SET NULL"), index=True)
    artist: Mapped[str] = mapped_column(String(512))
    title: Mapped[str] = mapped_column(String(512))
    album: Mapped[str | None] = mapped_column(String(512))
    album_artist: Mapped[str | None] = mapped_column(String(512))
    track_no: Mapped[int | None] = mapped_column(Integer)
    disc_no: Mapped[int | None] = mapped_column(Integer)
    year: Mapped[int | None] = mapped_column(Integer)
    genre: Mapped[str | None] = mapped_column(String(128))
    duration_s: Mapped[int | None] = mapped_column(Integer)
    # Source order determines the spelling shown for equivalent genre labels.
    genre_sources: Mapped[dict[str, list[str]] | None] = mapped_column(JSON)
    genres_checked_at: Mapped[datetime | None] = mapped_column(DateTime)
    moods_checked_at: Mapped[datetime | None] = mapped_column(DateTime)
    grey_checked_at: Mapped[datetime | None] = mapped_column(DateTime)
    isrc: Mapped[str | None] = mapped_column(String(16), index=True)
    # Source record used for the current metadata snapshot. Confirmed catalog refs are stored separately.
    ref: Mapped[str | None] = mapped_column(String(64), unique=True)
    explicit: Mapped[bool | None] = mapped_column(Boolean)
    # who made the beat, where the track's name said so («(prod. by X)»): not a performer, not part of the name
    # (app/library/titles.py)
    producer: Mapped[str | None] = mapped_column(String(300))
    fingerprint: Mapped[str] = mapped_column(String(1024))  # normalized "artist|title"
    # what the catalog said of the song when the track was made (a `CatalogTrack`): its cover, its album and
    # artists there. A track without a file is drawn from this; None — the catalog does not know the song
    catalog: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    created_by: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"), index=True)
    # a listener put its name right (app/library/edits.py): the lists the catalog answers show this name then
    renamed_at: Mapped[datetime | None] = mapped_column(DateTime)
    # it has a cover of its own (`track_covers`); the key changes with the picture, for the caches of a page
    cover_key: Mapped[str | None] = mapped_column(String(16))
    # the last tail of its name that is its version though no word of a version says so («(Night)» of «Valak
    # Mountain (Night)»), as the AI or a person told (`app/library/version_tail.py`); the rest the rule reads
    version: Mapped[str | None] = mapped_column(String(200))
    song_key: Mapped[str] = mapped_column(String(256), default="", server_default="")
    search_folded: Mapped[str] = mapped_column(Text, default="", server_default="")
    # Unrecognized file uploaded by a regular user: immediately playable by its uploader, hidden from global
    # discovery/search until a moderator approves it into the shared library.
    personal_only: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    # its files: given with a new track they are saved with it. Never read through here (a query names them)
    files: Mapped[list[TrackFile]] = relationship(lazy="raise", passive_deletes=True, cascade="save-update, merge")


class AlbumSplitDismissal(Base):
    """«Это разные альбомы»: albums of one name a listener said are separate releases. `key` — their ids, sorted,
    joined by commas: a group that gains or loses an album is a new question."""

    __tablename__ = "album_split_dismissals"

    id: Mapped[int] = mapped_column(primary_key=True)
    key: Mapped[str] = mapped_column(String(1024), unique=True)
    album_ids: Mapped[list[int]] = mapped_column(ARRAY(Integer))
    user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class TrackCard(Base):
    """A track as every list shows it, kept (`app.library.cards`; migration 30a000000004 says how it is kept fresh)."""

    __tablename__ = "track_cards"
    __table_args__ = (
        Index("ix_track_cards_deps", "deps", postgresql_using="gin"),
        Index("ix_track_cards_dirty", "track_id", postgresql_where=text("dirty")),
        Index("ix_track_cards_valid_until", "valid_until", postgresql_where=text("valid_until IS NOT NULL")),
    )

    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), primary_key=True)
    card: Mapped[dict[str, Any]] = mapped_column(JSONB)
    deps: Mapped[list[str]] = mapped_column(ARRAY(Text), default=list, server_default="{}")
    nd_digest: Mapped[str | None] = mapped_column(String(32))  # Navidrome's song as the card was drawn from it
    valid_until: Mapped[datetime | None] = mapped_column(DateTime)  # a search it tells of runs out then
    dirty: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    gen: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")
    built_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class TrackFile(Base):
    """A file of the library of a track. `uid` is written into the file as HOMEMUSIC_TRACK_ID (Navidrome's track
    PID); `nd_song_id` — the song Navidrome made of the file, known after its scan. One file of a track is its main
    one (`main`): the one that plays, goes to the offline copies and is the track's song in Navidrome; the others
    are kept beside it (a version without the censor's cuts picked next to the old one). What happens to a track's
    files is written in their journal (`TrackFileEvent`, `app.library.files`)."""

    __tablename__ = "track_files"
    __table_args__ = (Index("uq_track_files_main", "track_id", unique=True, postgresql_where=text("main")),
                      UniqueConstraint("nd_song_id", name="uq_track_files_nd_song_id"))  # a song of Navidrome is one file

    id: Mapped[int] = mapped_column(primary_key=True)
    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), index=True)
    uid: Mapped[str] = mapped_column(String(36), unique=True)
    path: Mapped[str] = mapped_column(String(1024), unique=True)  # relative to library/, forward slashes
    nd_song_id: Mapped[str | None] = mapped_column(String(64))
    bitrate_kbps: Mapped[int | None] = mapped_column(Integer)
    codec: Mapped[str | None] = mapped_column(String(16))
    source: Mapped[str | None] = mapped_column(String(32))  # hitmoz/hitmos_fm/ytdlp/upload/manual
    source_url: Mapped[str | None] = mapped_column(String(2048))
    source_upload_date: Mapped[date | None] = mapped_column(Date)
    acquired_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    locked: Mapped[bool] = mapped_column(Boolean, default=False)
    warnings: Mapped[list[str]] = mapped_column(JSONB, default=list)
    # the picture of its sound (app/library/acoustic.py): None — not drawn yet, empty — it could not be
    chroma: Mapped[bytes | None] = mapped_column(LargeBinary, deferred=True)
    compared: Mapped[bool] = mapped_column(Boolean, default=False)  # its sound compared with the files of about its length
    preview_checked_at: Mapped[datetime | None] = mapped_column(DateTime)
    preview_likeness: Mapped[float | None] = mapped_column(Float)
    bpm: Mapped[int | None] = mapped_column(Integer)
    musical_key: Mapped[str | None] = mapped_column(String(8))
    features_checked_at: Mapped[datetime | None] = mapped_column(DateTime)
    loudness_lufs: Mapped[float | None] = mapped_column(Float)
    sample_peak: Mapped[float | None] = mapped_column(Float)
    music_start_ms: Mapped[int | None] = mapped_column(Integer)
    music_end_ms: Mapped[int | None] = mapped_column(Integer)
    loudness_checked_at: Mapped[datetime | None] = mapped_column(DateTime)
    added_by: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    main: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    size_bytes: Mapped[int | None] = mapped_column(BigInteger)


class TrackAudioAnalysis(Base):
    """Cached GPU vocal analysis for a specific `TrackFile` (`app.vocal`): Demucs vocal ratio, Whisper word-level
    transcript, verification against the track's lyrics, timing offset, and audio censor-cut detections."""

    __tablename__ = "track_audio_analyses"

    file_uid: Mapped[str] = mapped_column(String(36), ForeignKey("track_files.uid", ondelete="CASCADE"), primary_key=True)
    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), index=True)
    vocal_ratio: Mapped[float | None] = mapped_column(Float)
    language: Mapped[str | None] = mapped_column(String(16))
    transcript_json: Mapped[list[dict[str, object]]] = mapped_column(JSONB, default=list)
    lyrics_hash: Mapped[str | None] = mapped_column(String(32))
    lyrics_match_ratio: Mapped[float | None] = mapped_column(Float)
    suggested_offset_ms: Mapped[int | None] = mapped_column(Integer)
    censor_hits_json: Mapped[list[dict[str, object]]] = mapped_column(JSONB, default=list)
    aligner_ver: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    checked_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class RecordingLikeness(Base):
    """How alike two files of the library sound (`app.library.acoustic`): 0.93 and over — one recording; between
    0.87 and that — perhaps one (a remaster, another master: a person listens); from 0.80 — recordings over one
    music (a version in another language, a cover over the original's backing). Pairs less alike are not kept. Each
    pair once, the lower file id first; a file gone takes its pairs along."""

    __tablename__ = "recording_likeness"
    __table_args__ = (CheckConstraint("file_a < file_b", name="ck_recording_likeness_order"),)

    file_a: Mapped[int] = mapped_column(ForeignKey("track_files.id", ondelete="CASCADE"), primary_key=True)
    file_b: Mapped[int] = mapped_column(ForeignKey("track_files.id", ondelete="CASCADE"), primary_key=True, index=True)
    likeness: Mapped[float] = mapped_column(Float)


class LibraryEvent(Base):
    """Unified append-only audit log for tracks, albums, and artists (`app.audit`), replacing both `edits` and
    `track_file_events`. Every mutation writes a row in the same DB transaction with who did it (`actor_kind`:
    user / ai / rule / system «Высшие силы»), why (`reason`), structured `diff_json`, and optional file-lifecycle
    columns (`file_id`, `trash_path`, `star_from`, `download_item_id`)."""

    __tablename__ = "library_events"
    __table_args__ = (
        Index("ix_library_events_entity_at", "entity_type", "entity_id", "at", "id"),
        Index("ix_library_events_entity_cat", "entity_type", "entity_id", "category", "at"),
        Index("ix_library_events_file_id", "file_id", postgresql_where=column("file_id").is_not(None)),
        Index("ix_library_events_star_from", "id", postgresql_where=column("star_from").is_not(None)),
        Index("ix_library_events_download_item_id", "download_item_id", postgresql_where=column("download_item_id").is_not(None)),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    entity_type: Mapped[str] = mapped_column(String(8))  # track | album | artist
    entity_id: Mapped[int] = mapped_column(Integer)
    at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)

    category: Mapped[str] = mapped_column(String(16))  # birth | meta | file | cover | tags | lyrics | link | merge
    kind: Mapped[str] = mapped_column(String(32))

    actor_kind: Mapped[str] = mapped_column(String(16), default="system")  # user | ai | rule | system
    actor_user_id: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    actor_label: Mapped[str | None] = mapped_column(String(80))

    reason: Mapped[str | None] = mapped_column(Text)
    diff_json: Mapped[dict[str, object]] = mapped_column(JSONB, default=dict)
    meta_json: Mapped[dict[str, object]] = mapped_column(JSONB, default=dict)

    ref_type: Mapped[str | None] = mapped_column(String(24))
    ref_id: Mapped[int | None] = mapped_column(Integer)
    batch_id: Mapped[str | None] = mapped_column(String(36))
    merged_from_id: Mapped[int | None] = mapped_column(Integer)

    file_id: Mapped[int | None] = mapped_column(ForeignKey("track_files.id", ondelete="SET NULL"))
    trash_path: Mapped[str | None] = mapped_column(String(2048))
    star_from: Mapped[str | None] = mapped_column(String(64))
    download_item_id: Mapped[int | None] = mapped_column(ForeignKey("download_items.id", ondelete="SET NULL"))

    @property
    def file_kind(self) -> str:
        return self.kind.removeprefix("file.")

    @property
    def file_data(self) -> dict[str, object]:
        raw = (self.meta_json or {}).get("file")
        return raw if isinstance(raw, dict) else {}

    @property
    def why_code(self) -> str:
        return str((self.meta_json or {}).get("why") or "")


# What plays a track, read with the track: the Navidrome song and the path of its main file (none: the track has
# no file, or Navidrome has not scanned it yet). Read-only — a file is changed through `app.library.files`.
Track.nd_song_id = column_property(
    select(TrackFile.nd_song_id).where(TrackFile.track_id == Track.id, TrackFile.main)
    .correlate_except(TrackFile).scalar_subquery())


Track.path = column_property(
    select(TrackFile.path).where(TrackFile.track_id == Track.id, TrackFile.main)
    .correlate_except(TrackFile).scalar_subquery())


class TrackCatalogRef(Base):
    """A confirmed external catalog record belonging to one Hub track."""

    __tablename__ = "track_catalog_refs"

    ref: Mapped[str] = mapped_column(String(64), primary_key=True)
    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), index=True)


class TrackLink(Base):
    """A library track's id on a music service (app/links.py): what «Поделиться ссылкой» is made of."""

    __tablename__ = "track_links"
    __table_args__ = (Index("ix_track_links_external", "service", "external_id"),)

    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), primary_key=True)
    service: Mapped[str] = mapped_column(String(16), primary_key=True)  # spotify/yandex/ytm
    external_id: Mapped[str] = mapped_column(String(128))
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class TrackCover(Base):
    """A track's own cover (app/library/edits.py): a square JPEG, in its file too."""

    __tablename__ = "track_covers"

    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), primary_key=True)
    image: Mapped[bytes] = mapped_column(LargeBinary)


class CoverVariant(Base):
    """A picture an album or a track has been met with (`app/library/covers_kept.py`): of a catalog's release of it,
    of its file, found, or uploaded. One picture is one variant however many places gave it — the best of them is
    kept (`same_picture`); the main one (★) is the album's cover, or the track's own (a track with none shows its
    album's). The image lies on the Hub's disk (`data/covers/variants/<sha>.jpg`)."""

    __tablename__ = "cover_variants"
    __table_args__ = (UniqueConstraint("subject_type", "subject_id", "sha", name="uq_cover_variant"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    subject_type: Mapped[str] = mapped_column(String(8))  # album / track
    subject_id: Mapped[int] = mapped_column(Integer)
    sha: Mapped[str] = mapped_column(String(64))  # of the image kept
    width: Mapped[int] = mapped_column(Integer)
    height: Mapped[int] = mapped_column(Integer)
    size: Mapped[int] = mapped_column(Integer)  # bytes
    pixels: Mapped[bytes] = mapped_column(LargeBinary)  # 16×16, as pictures are compared
    # where it was met: [{"source": "spotify", "release": "Hello (Single)"}, …] — the places of one picture
    sources: Mapped[list[Any]] = mapped_column(JSONB, default=list)
    main: Mapped[bool] = mapped_column(Boolean, default=False)
    added_by: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    added_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class TrashedTrack(Base):
    """A deleted track, while its file is kept in the trash (app/library/trash.py): what it was — the track, its
    files and where they went, the places it had in playlists, its tags — to bring it back as it was."""

    __tablename__ = "trashed_tracks"

    id: Mapped[int] = mapped_column(primary_key=True)
    track_id: Mapped[int] = mapped_column(Integer)  # the id it had: it gets it back while nothing has taken it
    title: Mapped[str] = mapped_column(String(512))
    artist: Mapped[str] = mapped_column(String(512))
    album: Mapped[str | None] = mapped_column(String(512))
    data_json: Mapped[dict[str, Any]] = mapped_column(JSONB)
    cover: Mapped[bytes | None] = mapped_column(LargeBinary)  # its own cover, if it had one
    deleted_by: Mapped[int | None] = mapped_column(ForeignKey("users.id", ondelete="SET NULL"))
    deleted_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class TrackApart(Base):
    """Two tracks a listener said are two recordings, not one («Разные»: of a pair alike by the sound, of a double):
    not offered to be joined again, whichever of the two would stay."""

    __tablename__ = "track_apart"

    low_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), primary_key=True)
    high_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), primary_key=True, index=True)


class TrackIsrc(Base):
    """Another recording code a track is known by, beside its own (`Track.isrc`, the one its file is tagged with): of
    a copy joined with it, of a catalog's record of it. A code is one recording's: one code under two tracks makes
    them a double. Rows with `censored=True` record a known clean/edited master's ISRC so download matching can reject
    it immediately without treating it as the same uncensored master."""

    __tablename__ = "track_isrcs"

    isrc: Mapped[str] = mapped_column(String(16), primary_key=True)
    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), index=True)
    censored: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False, server_default="false")


class TrackName(Base):
    """Another name a track is known by — the search reads them. `source`: renamed (the name it had) / file (what
    its file called it) / manual."""

    __tablename__ = "track_names"
    __table_args__ = (
        UniqueConstraint("track_id", "key", name="uq_track_names"),
        Index("ix_track_names_folded_trgm", "folded", postgresql_using="gin", postgresql_ops={"folded": "gin_trgm_ops"}),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"))
    name: Mapped[str] = mapped_column(String(512))
    key: Mapped[str] = mapped_column(String(512))
    folded: Mapped[str] = mapped_column(Text, default="", server_default="")
    source: Mapped[str] = mapped_column(String(16), default="manual")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


@event.listens_for(Album, "before_insert")
@event.listens_for(Album, "before_update")
def _sync_album_search_keys(_mapper: object, _connection: object, target: Album) -> None:
    target.search_folded = album_search_folded(target.album_artist, target.title)
    target.split_key = album_split_key(target.title, target.album_artist)


@event.listens_for(AlbumName, "before_insert")
@event.listens_for(AlbumName, "before_update")
def _sync_album_name_folded(_mapper: object, _connection: object, target: AlbumName) -> None:
    target.folded = fold_text(target.name)


@event.listens_for(Track, "before_insert")
@event.listens_for(Track, "before_update")
def _sync_track_search_folded(_mapper: object, _connection: object, target: Track) -> None:
    target.search_folded = track_search_folded(target.artist, target.title, target.album, target.catalog)
    target.song_key = normalize_title(target.title).latin[:256]


@event.listens_for(TrackName, "before_insert")
@event.listens_for(TrackName, "before_update")
def _sync_track_name_folded(_mapper: object, _connection: object, target: TrackName) -> None:
    target.folded = fold_text(target.name)


class Song(Base):
    """A song that several tracks are recordings of (app/library/versions.py). `preferred_track_id`: the version a
    list that shows the song once shows — said by hand, for everyone."""

    __tablename__ = "songs"

    id: Mapped[int] = mapped_column(primary_key=True)
    preferred_track_id: Mapped[int | None] = mapped_column(Integer)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class SongTrack(Base):
    """A track that is a version of a song, and a word for what it is («старая версия», «Deluxe»). A track is a
    version of one song at most; one that is nobody's version has no row."""

    __tablename__ = "song_tracks"

    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), primary_key=True)
    song_id: Mapped[int] = mapped_column(ForeignKey("songs.id", ondelete="CASCADE"), index=True)
    label: Mapped[str | None] = mapped_column(String(64))
    joined_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class CandidateCheck(Base):
    """Cached AI/acoustic evaluation of an external candidate file for a library track.

    Candidate audio is downloaded into a temporary directory and deleted immediately after analysis; only this
    lightweight verdict row stays in PostgreSQL so the worker never re-downloads rejected candidates and `FindFile`
    can show AI badges («Без цензуры», «Цензура», «Другой звук») right inside the file picker.
    """

    __tablename__ = "candidate_checks"
    __table_args__ = (UniqueConstraint("track_id", "ref", name="uq_candidate_checks_track_ref"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), index=True)
    ref: Mapped[str] = mapped_column(String(300))
    provider: Mapped[str] = mapped_column(String(40))
    title: Mapped[str] = mapped_column(String(300), default="")
    artist: Mapped[str] = mapped_column(String(300), default="")
    duration_s: Mapped[int | None] = mapped_column(Integer, nullable=True)
    codec: Mapped[str | None] = mapped_column(String(24), nullable=True)
    bitrate_kbps: Mapped[int | None] = mapped_column(Integer, nullable=True)
    verdict: Mapped[str] = mapped_column(String(24))  # clean | censored | wrong_audio | wrong_lyrics | error
    likeness: Mapped[float | None] = mapped_column(Float, nullable=True)
    censor_count: Mapped[int] = mapped_column(Integer, default=0)
    detail: Mapped[str] = mapped_column(String(300), default="")
    checked_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
