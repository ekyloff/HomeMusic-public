"""Admin: users with their AI spending and library numbers, invite codes."""

from __future__ import annotations

import asyncio

from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app import accounts, admin_users, quotas
from app.api.schemas.admin import (
    AdminDownloadOut,
    AdminUserDetailOut,
    AdminUserOut,
    AdminUsersOut,
    AiMonthOut,
    AiUsageOut,
    InviteIn,
    InviteOut,
    PermSpecOut,
    QuotaSummaryOut,
    UserAccessIn,
)
from app.api.schemas.common import OkOut
from app.auth import admin_user, require_perm
from app.db import get_session
from app.jobs.download_items import item_ref
from app.models.accounts import Invite, User
from app.permissions import DEFAULT_MODERATOR_PERMS, PERM_SPECS, sanitize_permissions

router = APIRouter(prefix="/api/admin", tags=["admin"])


@router.get("/users", response_model=AdminUsersOut)
async def users(_: User = Depends(admin_user), s: AsyncSession = Depends(get_session, scope="function")):
    hub_users = await admin_users.users(s)
    nd_users, counts = await asyncio.gather(admin_users.nd_users(),
                                            asyncio.gather(*(admin_users.nd_counts(u) for u in hub_users)))
    nd_by_name = {str(u.get("userName", "")).lower(): u for u in nd_users}
    stats = await admin_users.numbers(s, [u.id for u in hub_users])
    out = [AdminUserOut(**admin_users.user_row(u, stats.get(u.id, {}), nd_by_name.pop(u.nd_username.lower(), None), c))
           for u, c in zip(hub_users, counts, strict=True)]
    # Navidrome users who never opened the Hub: the admin sees them too (the player works without the Hub)
    out += [AdminUserOut(id=None, username=u.get("userName", ""), name=u.get("name") or "",
                         is_admin=bool(u.get("isAdmin")), role="admin" if u.get("isAdmin") else "user",
                         in_hub=False, created_at=admin_users.nd_time(u.get("createdAt")),
                         player_seen_at=admin_users.nd_time(u.get("lastAccessAt")), starred_songs=None, playlists=None)
            for u in nd_by_name.values()]
    total, last30 = await admin_users.ai_spent(s)
    return AdminUsersOut(users=out, ai_cost_usd=total, ai_cost_30d_usd=last30, library_tracks=await admin_users.library_tracks(s))


@router.get("/users/{user_id}", response_model=AdminUserDetailOut)
async def user_detail(user_id: int, _: User = Depends(admin_user), s: AsyncSession = Depends(get_session, scope="function")):
    user = await s.get(User, user_id)
    if user is None:
        raise HTTPException(404, "Нет такого пользователя")
    nd_users, counts = await asyncio.gather(admin_users.nd_users(), admin_users.nd_counts(user))
    nd = next((u for u in nd_users if str(u.get("userName", "")).lower() == user.nd_username.lower()), None)
    stats = (await admin_users.numbers(s, [user.id])).get(user.id, {})
    months = [AiMonthOut(month=m, cost_usd=c, requests=n) for m, c, n in await admin_users.ai_months(s, user)]
    recent = [AiUsageOut(kind=r.kind, tokens_in=r.tokens_in, tokens_out=r.tokens_out, cost_usd=round(r.cost_usd, 6),
                         created_at=r.created_at)
              for r in await admin_users.ai_recent(s, user)]
    downloads = []
    for d in await admin_users.recent_downloads(s, user):
        q = (d.query_json or {}).get("query") or {}
        downloads.append(AdminDownloadOut(artist=q.get("artist") or "", title=q.get("title") or "", status=d.status,
                                          track_id=d.track_id, track_ref=item_ref(d), created_at=d.created_at))
    q_sum = await quotas.quota_summary(s, user)
    perms_catalog = [
        PermSpecOut(key=p.key, title=p.title, description=p.description, default_for_moderator=p.default_for_moderator)
        for p in PERM_SPECS
    ]
    return AdminUserDetailOut(
        **admin_users.user_row(user, stats, nd, counts),
        ai_months=months, ai_recent=recent, recent_downloads=downloads,
        quotas=QuotaSummaryOut(**q_sum),
        available_permissions=perms_catalog,
    )


@router.put("/users/{user_id}/access", response_model=AdminUserDetailOut)
async def update_user_access(
    user_id: int,
    body: UserAccessIn,
    admin: User = Depends(admin_user),
    s: AsyncSession = Depends(get_session, scope="function"),
):
    """Update a user's role (`user` / `moderator` / `admin`), Telegram-style moderator permissions, and quotas."""
    user = await s.get(User, user_id)
    if user is None:
        raise HTTPException(404, "Нет такого пользователя")
    if user.id == admin.id and body.role != "admin":
        raise HTTPException(409, "Нельзя снять роль администратора с самого себя")
    prev_role = user.role
    user.role = body.role
    user.is_admin = body.role == "admin"
    if body.role == "moderator":
        if body.permissions is not None:
            user.permissions = sanitize_permissions(body.permissions)
        elif prev_role != "moderator" and not user.permissions:
            user.permissions = list(DEFAULT_MODERATOR_PERMS)
    elif body.role == "user":
        user.permissions = []
    if body.quotas is not None:
        fields = body.quotas.model_fields_set
        if "quota_tracks" in fields:
            user.quota_tracks = body.quotas.quota_tracks
        if "quota_download_gb" in fields:
            user.quota_download_gb = body.quotas.quota_download_gb
        if "quota_upload_gb" in fields:
            user.quota_upload_gb = body.quotas.quota_upload_gb
        if "quota_upload_files" in fields:
            user.quota_upload_files = body.quotas.quota_upload_files
        if "quota_tg_share_tracks" in fields:
            user.quota_tg_share_tracks = body.quotas.quota_tg_share_tracks
    await s.commit()
    return await user_detail(user_id, admin, s)


async def _invite_out(s: AsyncSession, inv: Invite) -> InviteOut:
    used_by = (await s.get(User, inv.used_by)).nd_username if inv.used_by else None
    return InviteOut(id=inv.id, code=accounts.format_code(inv.code), note=inv.note, status=accounts.invite_status(inv),
                     created_at=inv.created_at, expires_at=inv.expires_at, used_at=inv.used_at, used_by=used_by)


@router.get("/invites", response_model=list[InviteOut])
async def invites(_: User = Depends(require_perm("invite_users")), s: AsyncSession = Depends(get_session, scope="function")):
    return [await _invite_out(s, inv) for inv in await accounts.recent_invites(s)]


@router.post("/invites", response_model=InviteOut)
async def create_invite(body: InviteIn, actor: User = Depends(require_perm("invite_users")),
                        s: AsyncSession = Depends(get_session, scope="function")):
    return await _invite_out(s, await accounts.create_invite(s, actor, body.note, body.days))


@router.delete("/invites/{invite_id}")
async def delete_invite(invite_id: int, _: User = Depends(require_perm("invite_users")), s: AsyncSession = Depends(get_session, scope="function")) -> OkOut:
    inv = await s.get(Invite, invite_id)
    if inv is None:
        raise HTTPException(404, "Нет такого приглашения")
    if inv.used_at is not None:
        raise HTTPException(409, "Приглашение уже использовано")
    await accounts.delete_invite(s, inv)
    return OkOut()
