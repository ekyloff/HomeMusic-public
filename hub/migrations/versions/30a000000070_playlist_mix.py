"""Add playlist mix mode flag and per-item transition settings."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "30a000000070"
down_revision = "30a000000069"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "playlists",
        sa.Column("mix_enabled", sa.Boolean(), nullable=False, server_default=sa.text("false")),
    )
    op.add_column(
        "playlist_items",
        sa.Column("mix_transition", JSONB, nullable=True),
    )
    op.execute("UPDATE track_cards SET dirty = true")


def downgrade() -> None:
    op.drop_column("playlist_items", "mix_transition")
    op.drop_column("playlists", "mix_enabled")
