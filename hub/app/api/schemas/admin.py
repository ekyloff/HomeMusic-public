"""The admin's view of the users: invites, a user's downloads, what the AI cost."""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import Field

from app.models.accounts import UserRole
from app.schema import Schema


class PermSpecOut(Schema):
    key: str
    title: str
    description: str
    default_for_moderator: bool


class QuotaOverridesIn(Schema):
    quota_tracks: int | None = Field(None, ge=0, le=500_000)
    quota_download_gb: float | None = Field(None, ge=0, le=5000)
    quota_upload_gb: float | None = Field(None, ge=0, le=1000)
    quota_upload_files: int | None = Field(None, ge=0, le=100_000)
    quota_tg_share_tracks: int | None = Field(None, ge=5, le=100)


class QuotaSummaryOut(Schema):
    tracks_used: int = 0
    tracks_limit: int = 0
    download_gb_used: float = 0
    download_gb_limit: float = 0
    upload_gb_used: float = 0
    upload_gb_limit: float = 0
    upload_files_used: int = 0
    upload_files_limit: int = 0
    tg_share_tracks_limit: int = 10
    overrides: QuotaOverridesIn = QuotaOverridesIn()


class UserAccessIn(Schema):
    role: UserRole
    permissions: list[str] | None = None
    quotas: QuotaOverridesIn | None = None


class InviteIn(Schema):
    note: str = Field("", max_length=128)
    days: int | None = Field(None, ge=1, le=90)  # default INVITE_DAYS


class InviteOut(Schema):
    id: int
    code: str  # formatted «ABCD-EFGH»
    note: str
    status: Literal["active", "used", "expired"]
    created_at: datetime
    expires_at: datetime
    used_at: datetime | None = None
    used_by: str | None = None  # username


class AdminUserOut(Schema):
    """A Navidrome user with what the Hub knows about them. `id` is null for users who never opened the Hub."""

    id: int | None = None
    username: str
    name: str = ""
    is_admin: bool = False
    role: UserRole = "user"
    permissions: list[str] = []
    avatar_url: str | None = None
    in_hub: bool = True
    created_at: datetime | None = None
    last_seen_at: datetime | None = None  # last request to the Hub
    player_seen_at: datetime | None = None  # last playback event (or Navidrome lastAccessAt if never in Hub)
    email: str | None = None  # registered by email
    invite_note: str | None = None
    ai_cost_usd: float = 0
    ai_cost_30d_usd: float = 0
    ai_requests: int = 0
    ai_last_at: datetime | None = None
    downloads_done: int = 0
    downloads_failed: int = 0
    downloads_active: int = 0
    tracks_added: int = 0  # library tracks this user brought in (downloads and own files)
    uploads: int = 0
    starred_songs: int | None = None  # ♥, from Navidrome; null if it did not answer
    playlists: int | None = None


class AdminUsersOut(Schema):
    users: list[AdminUserOut]
    ai_cost_usd: float = 0
    ai_cost_30d_usd: float = 0
    library_tracks: int = 0


class AiUsageOut(Schema):
    kind: str
    tokens_in: int
    tokens_out: int
    cost_usd: float
    created_at: datetime


class AiMonthOut(Schema):
    month: str  # "2026-10"
    cost_usd: float
    requests: int


class AdminDownloadOut(Schema):
    artist: str
    title: str
    track_id: int | None = None
    track_ref: str | None = None
    status: str
    created_at: datetime


class AdminUserDetailOut(AdminUserOut):
    ai_months: list[AiMonthOut] = []
    ai_recent: list[AiUsageOut] = []
    recent_downloads: list[AdminDownloadOut] = []
    quotas: QuotaSummaryOut | None = None
    available_permissions: list[PermSpecOut] = []
