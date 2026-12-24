"""Add per-user quota_tg_share_tracks override column (5..100 tracks per Telegram share)."""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "30a000000068"
down_revision = "30a000000067"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("users", sa.Column("quota_tg_share_tracks", sa.Integer(), nullable=True))


def downgrade() -> None:
    op.drop_column("users", "quota_tg_share_tracks")
