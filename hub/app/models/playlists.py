"""Playlists and the play queue."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from sqlalchemy import (
    Boolean,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    String,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, utcnow


class PlaylistCover(Base):
    """A picture the user gave a playlist (app/api/playlists.py): shown instead of the one Navidrome makes."""

    __tablename__ = "playlist_covers"

    playlist_id: Mapped[int] = mapped_column(ForeignKey("playlists.id", ondelete="CASCADE"), primary_key=True)
    image: Mapped[bytes] = mapped_column(LargeBinary)  # a square JPEG
    key: Mapped[str] = mapped_column(String(16))  # changes with the picture: the page's cache follows it
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class Playlist(Base):
    """A playlist (ARCHITECTURE.md): the Hub's own, with tracks that may have no file yet. `kind`: "liked" —
    «Любимое», one per user; "user" — made by hand or by an import. What third-party apps see of it is a mirror in
    Navidrome (`nd_playlist_id`); `mirrored` — the songs the mirror was last given."""

    __tablename__ = "playlists"
    __table_args__ = (
        Index("ix_playlists_user", "user_id", "kind"),
        # «Любимое» and «Микс дня» are one per user: two requests at once cannot make two
        Index("uq_playlists_one_of_a_kind", "user_id", "kind", unique=True, postgresql_where=text("kind IN ('liked', 'mix')")),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    position: Mapped[int | None] = mapped_column()
    kind: Mapped[str] = mapped_column(String(8), default="user")
    name: Mapped[str] = mapped_column(String(200))
    nd_playlist_id: Mapped[str | None] = mapped_column(String(64), index=True)
    mirrored: Mapped[list[Any]] = mapped_column(JSONB, default=list)
    nd_cover: Mapped[str | None] = mapped_column(String(128))  # the picture Navidrome makes of the mirror's albums
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    # «Любимое»: what it was last made from (`favorites_liked.project_liked`): the same inputs make the same list
    projected_from: Mapped[str | None] = mapped_column(String(64))
    is_public: Mapped[bool] = mapped_column(Boolean, default=True, server_default=text("true"))
    mix_enabled: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))


class SavedPlaylist(Base):
    """Another user's public playlist saved/liked into a listener's own library (read-only mirror link)."""

    __tablename__ = "saved_playlists"

    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    playlist_id: Mapped[int] = mapped_column(ForeignKey("playlists.id", ondelete="CASCADE"), primary_key=True, index=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class PlaylistItem(Base):
    """A track's place in a playlist — one at most: a playlist holds a track once (two tracks found to be one song
    are one place: `library.tracks.merge_into`)."""

    __tablename__ = "playlist_items"
    __table_args__ = (Index("ix_playlist_items_order", "playlist_id", "position"),
                      UniqueConstraint("playlist_id", "track_id", name="uq_playlist_items_track"))

    id: Mapped[int] = mapped_column(primary_key=True)
    playlist_id: Mapped[int] = mapped_column(ForeignKey("playlists.id", ondelete="CASCADE"))
    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), index=True)
    position: Mapped[int] = mapped_column(Integer)
    added_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    mix_transition: Mapped[dict[str, str | int] | None] = mapped_column(JSONB, nullable=True)


class PlaybackQueueItem(Base):
    __tablename__ = "playback_queue_items"
    __table_args__ = (
        Index("ix_playback_queue_pending", "user_id", "finished_at", "position", "id"),
        UniqueConstraint("user_id", "source_key", name="uq_playback_queue_source"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    track_id: Mapped[int | None] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), index=True)
    track: Mapped[dict[str, Any]] = mapped_column(JSONB)
    source_key: Mapped[str | None] = mapped_column(String(64))
    position: Mapped[int | None] = mapped_column(Integer)
    claim: Mapped[str | None] = mapped_column(String(64))
    claim_until: Mapped[datetime | None] = mapped_column(DateTime)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime)


ShuffleMode = Literal["off", "on", "smart"]


class ListShuffleMode(Base):
    """Saved per-list shuffle mode (playlist, liked, album, artist, selection) synced across a user's devices."""

    __tablename__ = "list_shuffle_modes"

    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    list_key: Mapped[str] = mapped_column(String(128), primary_key=True)
    mode: Mapped[ShuffleMode] = mapped_column(String(8))
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class LibraryMark(Base):
    """Album pins and playlist preferences. Album likes live in the favorites journal."""

    __tablename__ = "library_marks"

    user_id: Mapped[int] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    path: Mapped[str] = mapped_column(String(512), primary_key=True)
    kind: Mapped[str] = mapped_column(String(8))
    playlist_id: Mapped[int | None] = mapped_column(ForeignKey("playlists.id", ondelete="CASCADE"), index=True)
    title: Mapped[str] = mapped_column(String(512))
    artist: Mapped[str] = mapped_column(String(512))
    cover: Mapped[str | None] = mapped_column(String(4096))
    liked: Mapped[bool] = mapped_column(default=False)
    pinned_at: Mapped[datetime | None] = mapped_column(DateTime)
