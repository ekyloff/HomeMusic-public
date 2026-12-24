"""Per-user library quotas (collection size, new downloaded disk space, personal uploads) and disk safety brake."""

from __future__ import annotations

import shutil
from dataclasses import dataclass
from typing import TypedDict

from fastapi import HTTPException
from sqlalchemy import func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.models.accounts import User
from app.models.library import Track, TrackFile
from app.models.playlists import Playlist, PlaylistItem
from app.permissions import UserRole, effective_role

GB = 1024 * 1024 * 1024
SERVER_MIN_FREE_GB = 45.0
MIN_TG_SHARE_TRACKS = 5
MAX_TG_SHARE_TRACKS = 100


@dataclass(frozen=True)
class QuotaLimits:
    """0 means unlimited (except `tg_share_tracks`, which is always clamped to `5..100`)."""

    tracks: int
    download_gb: float
    upload_gb: float
    upload_files: int
    tg_share_tracks: int = 10


ROLE_DEFAULTS: dict[UserRole, QuotaLimits] = {
    "user": QuotaLimits(tracks=15_000, download_gb=30.0, upload_gb=2.0, upload_files=200, tg_share_tracks=10),
    "moderator": QuotaLimits(tracks=0, download_gb=60.0, upload_gb=10.0, upload_files=1_000, tg_share_tracks=30),
    "admin": QuotaLimits(tracks=0, download_gb=0.0, upload_gb=0.0, upload_files=0, tg_share_tracks=100),
}


@dataclass(frozen=True)
class QuotaUsage:
    tracks: int
    download_gb: float
    upload_gb: float
    upload_files: int


def clamp_tg_share_tracks(value: int | None, default: int) -> int:
    if value is None:
        return default
    return max(MIN_TG_SHARE_TRACKS, min(MAX_TG_SHARE_TRACKS, int(value)))


def limits_for(user: User) -> QuotaLimits:
    role = effective_role(user)
    base = ROLE_DEFAULTS[role]
    raw_tg = getattr(user, "quota_tg_share_tracks", None)
    tg_tracks = clamp_tg_share_tracks(raw_tg, base.tg_share_tracks)
    if role == "admin":
        return QuotaLimits(
            tracks=base.tracks,
            download_gb=base.download_gb,
            upload_gb=base.upload_gb,
            upload_files=base.upload_files,
            tg_share_tracks=tg_tracks,
        )
    return QuotaLimits(
        tracks=base.tracks if user.quota_tracks is None else max(0, int(user.quota_tracks)),
        download_gb=base.download_gb if user.quota_download_gb is None else max(0.0, float(user.quota_download_gb)),
        upload_gb=base.upload_gb if user.quota_upload_gb is None else max(0.0, float(user.quota_upload_gb)),
        upload_files=base.upload_files if user.quota_upload_files is None else max(0, int(user.quota_upload_files)),
        tg_share_tracks=tg_tracks,
    )


async def usage_for(s: AsyncSession, user_id: int) -> QuotaUsage:
    tracks_count = int(
        (
            await s.execute(
                select(func.count(func.distinct(PlaylistItem.track_id)))
                .join(Playlist, Playlist.id == PlaylistItem.playlist_id)
                .where(Playlist.user_id == user_id, Playlist.kind.in_(("liked", "user")))
            )
        ).scalar_one()
        or 0
    )

    est_bytes = func.coalesce(
        TrackFile.size_bytes,
        func.coalesce(TrackFile.bitrate_kbps, 256) * func.coalesce(Track.duration_s, 210) * 125,
    )
    dl_bytes = int(
        (
            await s.execute(
                select(func.coalesce(func.sum(est_bytes), 0))
                .join(Track, Track.id == TrackFile.track_id)
                .where(
                    Track.created_by == user_id,
                    or_(TrackFile.source.is_(None), TrackFile.source != "upload"),
                )
            )
        ).scalar_one()
        or 0
    )

    up_row = (
        await s.execute(
            select(
                func.coalesce(func.sum(est_bytes), 0),
                func.count(TrackFile.id),
            )
            .join(Track, Track.id == TrackFile.track_id)
            .where(Track.created_by == user_id, TrackFile.source == "upload")
        )
    ).one()
    up_bytes = int(up_row[0] or 0)
    up_files = int(up_row[1] or 0)

    return QuotaUsage(
        tracks=tracks_count,
        download_gb=round(dl_bytes / GB, 2),
        upload_gb=round(up_bytes / GB, 2),
        upload_files=up_files,
    )


def server_free_gb() -> float | None:
    try:
        du = shutil.disk_usage(get_settings().library_dir)
        return du.free / GB
    except OSError:
        return None


def _check_disk_brake(user: User) -> None:
    if effective_role(user) == "admin":
        return
    free = server_free_gb()
    if free is not None and free < SERVER_MIN_FREE_GB:
        raise HTTPException(
            507,
            "На диске сервера осталось мало свободного места — загрузка новых файлов временно приостановлена",
        )


async def check_collection_quota(s: AsyncSession, user: User, adding: int = 1) -> None:
    lim = limits_for(user)
    if lim.tracks <= 0:
        return
    u = await usage_for(s, user.id)
    if u.tracks + adding > lim.tracks:
        raise HTTPException(
            403,
            f"Достигнут лимит коллекции ({lim.tracks:,} треков). Попросите администратора увеличить квоту.".replace(",", " "),
        )


async def check_download_quota(s: AsyncSession, user: User) -> None:
    _check_disk_brake(user)
    lim = limits_for(user)
    if lim.download_gb <= 0:
        return
    u = await usage_for(s, user.id)
    if u.download_gb >= lim.download_gb:
        raise HTTPException(
            403,
            f"Исчерпана квота на скачивание новых треков ({u.download_gb:.1f} / {lim.download_gb:.0f} ГБ). "
            "Треки, которые уже есть на сервере, можно слушать и добавлять без ограничений.",
        )


async def check_upload_quota(s: AsyncSession, user: User, adding_bytes: int = 0, adding_files: int = 1) -> None:
    _check_disk_brake(user)
    lim = limits_for(user)
    if lim.upload_gb <= 0 and lim.upload_files <= 0:
        return
    u = await usage_for(s, user.id)
    if lim.upload_files > 0 and u.upload_files + adding_files > lim.upload_files:
        raise HTTPException(
            403,
            f"Достигнут лимит своих загрузок ({lim.upload_files} файлов). Попросите администратора увеличить квоту.",
        )
    if lim.upload_gb > 0 and u.upload_gb + (adding_bytes / GB) > lim.upload_gb:
        raise HTTPException(
            403,
            f"Исчерпана квота на загрузку своих файлов ({u.upload_gb:.2f} / {lim.upload_gb:.1f} ГБ).",
        )


class QuotaOverridesDict(TypedDict):
    quota_tracks: int | None
    quota_download_gb: float | None
    quota_upload_gb: float | None
    quota_upload_files: int | None
    quota_tg_share_tracks: int | None


class QuotaSummaryDict(TypedDict):
    tracks_used: int
    tracks_limit: int
    download_gb_used: float
    download_gb_limit: float
    upload_gb_used: float
    upload_gb_limit: float
    upload_files_used: int
    upload_files_limit: int
    tg_share_tracks_limit: int
    overrides: QuotaOverridesDict


async def quota_summary(s: AsyncSession, user: User) -> QuotaSummaryDict:
    lim = limits_for(user)
    u = await usage_for(s, user.id)
    return {
        "tracks_used": u.tracks,
        "tracks_limit": lim.tracks,
        "download_gb_used": u.download_gb,
        "download_gb_limit": lim.download_gb,
        "upload_gb_used": u.upload_gb,
        "upload_gb_limit": lim.upload_gb,
        "upload_files_used": u.upload_files,
        "upload_files_limit": lim.upload_files,
        "tg_share_tracks_limit": lim.tg_share_tracks,
        "overrides": {
            "quota_tracks": user.quota_tracks,
            "quota_download_gb": user.quota_download_gb,
            "quota_upload_gb": user.quota_upload_gb,
            "quota_upload_files": user.quota_upload_files,
            "quota_tg_share_tracks": getattr(user, "quota_tg_share_tracks", None),
        },
    }
