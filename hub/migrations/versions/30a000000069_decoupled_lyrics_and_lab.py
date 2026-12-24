"""Add decoupled lyric_texts, lyric_timings, lyric_lab_items tables and aligner_ver column."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "30a000000069"
down_revision = "30a000000068"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "lyric_texts",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("track_id", sa.Integer(), sa.ForeignKey("tracks.id", ondelete="CASCADE"), nullable=False),
        sa.Column("norm_hash", sa.String(32), nullable=False),
        sa.Column("lines_text", JSONB, nullable=False, server_default=sa.text("'[]'::jsonb")),
        sa.Column("stripped_ads", JSONB, nullable=False, server_default=sa.text("'[]'::jsonb")),
        sa.Column("sources", JSONB, nullable=False, server_default=sa.text("'[]'::jsonb")),
        sa.Column("is_manual", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("has_censor_masks", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("vocal_match", sa.Float(), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False, server_default=sa.func.now()),
        sa.Column("updated_at", sa.DateTime(), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("track_id", "norm_hash", name="uq_lyric_texts_track_norm"),
    )
    op.create_index("ix_lyric_texts_track_id", "lyric_texts", ["track_id"])

    op.create_table(
        "lyric_timings",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("track_id", sa.Integer(), sa.ForeignKey("tracks.id", ondelete="CASCADE"), nullable=False),
        sa.Column("text_id", sa.Integer(), sa.ForeignKey("lyric_texts.id", ondelete="CASCADE"), nullable=False),
        sa.Column("source", sa.String(16), nullable=False),
        sa.Column("file_uid", sa.String(36), nullable=True),
        sa.Column("kind", sa.String(8), nullable=False),
        sa.Column("digest", sa.String(64), nullable=False),
        sa.Column("lines_json", JSONB, nullable=False, server_default=sa.text("'[]'::jsonb")),
        sa.Column("has_duet_bg", sa.Boolean(), nullable=False, server_default=sa.text("false")),
        sa.Column("offset_ms", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("drift_iqr_ms", sa.Integer(), nullable=True),
        sa.Column("anchored_lines", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("score", sa.Float(), nullable=False, server_default="0"),
        sa.Column("created_at", sa.DateTime(), nullable=False, server_default=sa.func.now()),
        sa.UniqueConstraint("text_id", "source", "digest", name="uq_lyric_timings_content"),
    )
    op.create_index("ix_lyric_timings_track_id", "lyric_timings", ["track_id"])
    op.create_index("ix_lyric_timings_text_id", "lyric_timings", ["text_id"])

    op.create_table(
        "lyric_lab_items",
        sa.Column("track_id", sa.Integer(), sa.ForeignKey("tracks.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("bucket", sa.String(24), nullable=False),
        sa.Column("status", sa.String(16), nullable=False, server_default="queued"),
        sa.Column("before_kind", sa.String(8), nullable=False, server_default="none"),
        sa.Column("before_source", sa.String(16), nullable=True),
        sa.Column("before_offset_ms", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("before_vocal_match", sa.Float(), nullable=True),
        sa.Column("before_drift_iqr_ms", sa.Integer(), nullable=True),
        sa.Column("before_lines_json", JSONB, nullable=True),
        sa.Column("before_plain", sa.Text(), nullable=True),
        sa.Column("after_text_id", sa.Integer(), sa.ForeignKey("lyric_texts.id", ondelete="SET NULL"), nullable=True),
        sa.Column("after_timing_id", sa.Integer(), sa.ForeignKey("lyric_timings.id", ondelete="SET NULL"), nullable=True),
        sa.Column("after_kind", sa.String(8), nullable=False, server_default="none"),
        sa.Column("after_text_sources", JSONB, nullable=False, server_default=sa.text("'[]'::jsonb")),
        sa.Column("after_timing_source", sa.String(16), nullable=True),
        sa.Column("after_offset_ms", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("after_vocal_match", sa.Float(), nullable=True),
        sa.Column("after_drift_iqr_ms", sa.Integer(), nullable=True),
        sa.Column("after_lines_json", JSONB, nullable=True),
        sa.Column("after_plain", sa.Text(), nullable=True),
        sa.Column("stripped_ads", JSONB, nullable=False, server_default=sa.text("'[]'::jsonb")),
        sa.Column("preview_ms", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("summary", sa.Text(), nullable=False, server_default=""),
        sa.Column("verdict", sa.String(16), nullable=True),
        sa.Column("updated_at", sa.DateTime(), nullable=False, server_default=sa.func.now()),
    )
    op.create_index("ix_lyric_lab_items_bucket", "lyric_lab_items", ["bucket"])

    op.add_column(
        "lyrics",
        sa.Column("text_id", sa.Integer(), sa.ForeignKey("lyric_texts.id", ondelete="SET NULL"), nullable=True),
    )
    op.add_column(
        "lyrics",
        sa.Column("timing_id", sa.Integer(), sa.ForeignKey("lyric_timings.id", ondelete="SET NULL"), nullable=True),
    )
    op.add_column(
        "lyrics",
        sa.Column("text_pinned", sa.Boolean(), nullable=False, server_default=sa.text("false")),
    )
    op.create_index("ix_lyrics_text_id", "lyrics", ["text_id"])
    op.create_index("ix_lyrics_timing_id", "lyrics", ["timing_id"])

    op.add_column(
        "lyrics_source_reads",
        sa.Column("text_id", sa.Integer(), sa.ForeignKey("lyric_texts.id", ondelete="SET NULL"), nullable=True),
    )
    op.add_column(
        "lyrics_source_reads",
        sa.Column("timing_id", sa.Integer(), sa.ForeignKey("lyric_timings.id", ondelete="SET NULL"), nullable=True),
    )
    op.create_index("ix_lyrics_source_reads_text_id", "lyrics_source_reads", ["text_id"])
    op.create_index("ix_lyrics_source_reads_timing_id", "lyrics_source_reads", ["timing_id"])

    op.add_column(
        "track_audio_analyses",
        sa.Column("aligner_ver", sa.Integer(), nullable=False, server_default="0"),
    )


def downgrade() -> None:
    op.drop_column("track_audio_analyses", "aligner_ver")
    op.drop_index("ix_lyrics_source_reads_timing_id", table_name="lyrics_source_reads")
    op.drop_index("ix_lyrics_source_reads_text_id", table_name="lyrics_source_reads")
    op.drop_column("lyrics_source_reads", "timing_id")
    op.drop_column("lyrics_source_reads", "text_id")
    op.drop_index("ix_lyrics_timing_id", table_name="lyrics")
    op.drop_index("ix_lyrics_text_id", table_name="lyrics")
    op.drop_column("lyrics", "text_pinned")
    op.drop_column("lyrics", "timing_id")
    op.drop_column("lyrics", "text_id")
    op.drop_index("ix_lyric_lab_items_bucket", table_name="lyric_lab_items")
    op.drop_table("lyric_lab_items")
    op.drop_index("ix_lyric_timings_text_id", table_name="lyric_timings")
    op.drop_index("ix_lyric_timings_track_id", table_name="lyric_timings")
    op.drop_table("lyric_timings")
    op.drop_index("ix_lyric_texts_track_id", table_name="lyric_texts")
    op.drop_table("lyric_texts")
