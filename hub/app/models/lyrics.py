"""Lyrics: the texts, their variants and sources, translations."""

from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from sqlalchemy import (
    BigInteger,
    Boolean,
    DateTime,
    Float,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    and_,
    column,
    func,
    literal_column,
    text,
)
from sqlalchemy.dialects.postgresql import ARRAY, JSONB
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, utcnow

LyricsKind = Literal["word", "synced", "plain", "none"]  # timed by the word, by the line, not timed, not found


LyricsReadStatus = Literal["found", "none", "instrumental", "timeout", "error"]  # what a source said when asked


class Lyrics(Base):
    """Selected lyrics and their search projection for the player, tags and Subsonic."""

    __tablename__ = "lyrics"
    __table_args__ = (
        Index("ix_lyrics_search_text_trgm", "search_text", postgresql_using="gin", postgresql_ops={"search_text": "gin_trgm_ops"}),
        Index(
            "ix_lyrics_search_text_tsv",
            func.to_tsvector(
                literal_column("'simple'::regconfig"),
                func.replace(func.lower(column("search_text")), literal_column("'ё'"), literal_column("'е'")),
            ),
            postgresql_using="gin",
            postgresql_where=and_(column("kind") != "none", column("search_text").is_not(None)),
        ),
    )

    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), primary_key=True)
    variant_id: Mapped[int | None] = mapped_column(ForeignKey("lyrics_variants.id", ondelete="SET NULL"), index=True)
    text_id: Mapped[int | None] = mapped_column(ForeignKey("lyric_texts.id", ondelete="SET NULL"), index=True)
    timing_id: Mapped[int | None] = mapped_column(ForeignKey("lyric_timings.id", ondelete="SET NULL"), index=True)
    kind: Mapped[LyricsKind] = mapped_column(String(8), index=True)
    source: Mapped[str | None] = mapped_column(String(16))  # file/lrclib/netease/ovh
    # [{"t": ms, "text": str, "end"?: ms, "words"?: [{"t": ms, "text": str}]}] — a timed text
    lines_json: Mapped[list[Any] | None] = mapped_column(JSONB)
    plain: Mapped[str | None] = mapped_column(Text)  # a text without timings
    search_text: Mapped[str | None] = mapped_column(Text)  # the whole text, case-folded: the search inside lyrics
    offset_ms: Mapped[int] = mapped_column(Integer, default=0)  # the user's shift of the timings
    pinned: Mapped[bool] = mapped_column(Boolean, default=False)  # chosen by hand: the search leaves it alone
    text_pinned: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    fetched_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


LYRICS_SEARCH_TSV = func.to_tsvector(
    literal_column("'simple'::regconfig"),
    func.replace(func.lower(Lyrics.search_text), literal_column("'ё'"), literal_column("'е'")),
)


class LyricsVariant(Base):
    """An immutable source snapshot or a text derived from another snapshot."""

    __tablename__ = "lyrics_variants"
    __table_args__ = (UniqueConstraint("track_id", "source", "digest", name="uq_lyrics_variant_content"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"))
    source: Mapped[str] = mapped_column(String(16))
    kind: Mapped[LyricsKind] = mapped_column(String(8))
    digest: Mapped[str] = mapped_column(String(64))
    lines_json: Mapped[list[Any] | None] = mapped_column(JSONB)
    plain: Mapped[str | None] = mapped_column(Text)
    parent_id: Mapped[int | None] = mapped_column(ForeignKey("lyrics_variants.id", ondelete="SET NULL"), index=True)
    details: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class LyricText(Base):
    """Canonical cleaned song words per track, decoupled from karaoke timestamps."""

    __tablename__ = "lyric_texts"
    __table_args__ = (UniqueConstraint("track_id", "norm_hash", name="uq_lyric_texts_track_norm"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), index=True)
    norm_hash: Mapped[str] = mapped_column(String(32))
    lines_text: Mapped[list[str]] = mapped_column(JSONB, default=list)
    stripped_ads: Mapped[list[str]] = mapped_column(JSONB, default=list)
    sources: Mapped[list[str]] = mapped_column(JSONB, default=list)
    is_manual: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    has_censor_masks: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    vocal_match: Mapped[float | None] = mapped_column(Float)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class LyricTiming(Base):
    """Karaoke / timestamp layer attached to a canonical `LyricText` and scored against vocal audio."""

    __tablename__ = "lyric_timings"
    __table_args__ = (UniqueConstraint("text_id", "source", "digest", name="uq_lyric_timings_content"),)

    id: Mapped[int] = mapped_column(primary_key=True)
    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), index=True)
    text_id: Mapped[int] = mapped_column(ForeignKey("lyric_texts.id", ondelete="CASCADE"), index=True)
    source: Mapped[str] = mapped_column(String(16))
    file_uid: Mapped[str | None] = mapped_column(String(36))
    kind: Mapped[LyricsKind] = mapped_column(String(8))
    digest: Mapped[str] = mapped_column(String(64))
    lines_json: Mapped[list[dict[str, object]]] = mapped_column(JSONB, default=list)
    has_duet_bg: Mapped[bool] = mapped_column(Boolean, default=False, server_default=text("false"))
    offset_ms: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    drift_iqr_ms: Mapped[int | None] = mapped_column(Integer)
    anchored_lines: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    score: Mapped[float] = mapped_column(Float, default=0.0, server_default="0")
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class LyricLabItem(Base):
    """Shadow «Before / After» audition item for the Admin Lyrics Lab stand."""

    __tablename__ = "lyric_lab_items"

    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), primary_key=True)
    bucket: Mapped[str] = mapped_column(String(24), index=True)
    status: Mapped[str] = mapped_column(String(16), default="queued", server_default="queued")
    before_kind: Mapped[str] = mapped_column(String(8), default="none")
    before_source: Mapped[str | None] = mapped_column(String(16))
    before_offset_ms: Mapped[int] = mapped_column(Integer, default=0)
    before_vocal_match: Mapped[float | None] = mapped_column(Float)
    before_drift_iqr_ms: Mapped[int | None] = mapped_column(Integer)
    before_lines_json: Mapped[list[dict[str, object]] | None] = mapped_column(JSONB)
    before_plain: Mapped[str | None] = mapped_column(Text)
    after_text_id: Mapped[int | None] = mapped_column(ForeignKey("lyric_texts.id", ondelete="SET NULL"))
    after_timing_id: Mapped[int | None] = mapped_column(ForeignKey("lyric_timings.id", ondelete="SET NULL"))
    after_kind: Mapped[str] = mapped_column(String(8), default="none")
    after_text_sources: Mapped[list[str]] = mapped_column(JSONB, default=list)
    after_timing_source: Mapped[str | None] = mapped_column(String(16))
    after_offset_ms: Mapped[int] = mapped_column(Integer, default=0)
    after_vocal_match: Mapped[float | None] = mapped_column(Float)
    after_drift_iqr_ms: Mapped[int | None] = mapped_column(Integer)
    after_lines_json: Mapped[list[dict[str, object]] | None] = mapped_column(JSONB)
    after_plain: Mapped[str | None] = mapped_column(Text)
    stripped_ads: Mapped[list[str]] = mapped_column(JSONB, default=list)
    preview_ms: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    summary: Mapped[str] = mapped_column(Text, default="", server_default="")
    verdict: Mapped[str | None] = mapped_column(String(16))
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class LyricsSourceRead(Base):
    """The latest lookup of a source for the recording's current identifiers."""

    __tablename__ = "lyrics_source_reads"

    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), primary_key=True)
    source: Mapped[str] = mapped_column(String(16), primary_key=True)
    query_key: Mapped[str] = mapped_column(String(64))
    variant_id: Mapped[int | None] = mapped_column(ForeignKey("lyrics_variants.id", ondelete="SET NULL"), index=True)
    text_id: Mapped[int | None] = mapped_column(ForeignKey("lyric_texts.id", ondelete="SET NULL"), index=True)
    timing_id: Mapped[int | None] = mapped_column(ForeignKey("lyric_timings.id", ondelete="SET NULL"), index=True)
    status: Mapped[LyricsReadStatus] = mapped_column(String(12))
    checked_at: Mapped[datetime] = mapped_column(DateTime)


class LyricsTranslation(Base):
    """A translation keyed by the recording, its exact ordered text, and the target language."""

    __tablename__ = "lyrics_translations"

    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), primary_key=True)
    lang: Mapped[str] = mapped_column(String(8), primary_key=True)  # ru/en/...
    source_sig: Mapped[str] = mapped_column(String(40), primary_key=True)
    provider: Mapped[str | None] = mapped_column(String(16))  # llm (legacy: google/mymemory)
    model: Mapped[str | None] = mapped_column(String(120))  # LLM model id that produced this translation (NULL = legacy)
    prompt_ver: Mapped[int] = mapped_column(Integer, default=1, server_default="1")
    lines_json: Mapped[list[Any] | None] = mapped_column(JSONB)  # line for line with the text it was made of
    edited_json: Mapped[list[Any] | None] = mapped_column(JSONB)  # the lines a listener corrected by hand
    created_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)


class TrackLyricSignature(Base):
    """Incremental 64-int MinHash + LSH band index for O(1) lyric twin and cross-title cover discovery."""

    __tablename__ = "track_lyric_signatures"
    __table_args__ = (
        Index("ix_track_lyric_signatures_bands", "bands", postgresql_using="gin"),
    )

    track_id: Mapped[int] = mapped_column(ForeignKey("tracks.id", ondelete="CASCADE"), primary_key=True)
    source_hash: Mapped[str] = mapped_column(String(32))
    word_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    shingle_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    minhash: Mapped[list[int]] = mapped_column(ARRAY(BigInteger), default=list, server_default="{}")
    bands: Mapped[list[str]] = mapped_column(ARRAY(Text), default=list, server_default="{}")
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=utcnow)
