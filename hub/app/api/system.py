"""Health, share-target fallback."""

from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import re
from pathlib import Path
from typing import Any, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import RedirectResponse, Response
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import background_policy, host_guard, now_playing
from app.api.schemas.common import OkOut
from app.api.schemas.health import HealthOut, HealthProvidersOut, HitmozHealthOut
from app.auth import COOKIE, admin_user, current_user
from app.config import get_settings
from app.db import get_session
from app.errors import EXTERNAL_ERRORS
from app.housekeeping import download_status_counts, smoke_test_providers
from app.library.navidrome import admin_client
from app.models.accounts import User
from app.schema import Schema
from app.services import svc

log = logging.getLogger(__name__)
router = APIRouter(tags=["system"])


async def _navidrome_ok() -> bool:
    nd = admin_client()
    try:
        return await asyncio.wait_for(nd.ping(), timeout=5)
    except EXTERNAL_ERRORS:
        return False
    finally:
        await nd.aclose()


_BUILD_META = re.compile(r'<meta\s+name="hm-build"\s+content="([^"]+)"')
_build_cache: tuple[tuple[str, int, int], str | None] | None = None


def web_build(static_dir: Path) -> str | None:
    """Build id of the PWA in `static_dir` (stamped into index.html by web/vite.config.ts); None without a build."""
    global _build_cache
    index = static_dir / "index.html"
    try:
        st = index.stat()
    except OSError:
        return None
    key = (str(index), st.st_mtime_ns, st.st_size)
    if _build_cache is None or _build_cache[0] != key:
        m = _BUILD_META.search(index.read_text(encoding="utf-8", errors="replace"))
        _build_cache = (key, m.group(1) if m else None)
    return _build_cache[1]


@router.get("/api/ping", include_in_schema=False)
async def ping():
    """The Hub answers: what a page asks to know it can reach it (`web/src/lib/reach.ts`). Asks nothing of anyone
    else, so that a slow Navidrome is not taken for a lost connection."""
    return Response(status_code=204, headers={"Cache-Control": "no-store"})


@router.get("/healthz", response_model=HealthOut)
async def healthz():
    return HealthOut(ok=True, navidrome=await _navidrome_ok(), web_build=web_build(get_settings().static_dir))


@router.get("/api/system/health", response_model=HealthOut)
async def health(user: User = Depends(admin_user)):
    providers = HealthProvidersOut()
    hitmoz = svc.providers.get("hitmoz")
    if hitmoz is not None and hasattr(hitmoz, "health"):
        try:
            providers.hitmoz_domain = HitmozHealthOut.model_validate(await hitmoz.health())
        except (*EXTERNAL_ERRORS, ValueError) as e:
            providers.hitmoz_domain = HitmozHealthOut(ok=False, error=repr(e))
    providers.search = await smoke_test_providers()
    return HealthOut(ok=True, navidrome=await _navidrome_ok(), providers=providers,
                     web_build=web_build(get_settings().static_dir))


@router.post("/share-target", response_class=RedirectResponse)
async def share_target(request: Request, s: AsyncSession = Depends(get_session, scope="function")):
    """Fallback when the service worker did not intercept the share (e.g. first launch before SW install)."""

    if not request.cookies.get(COOKIE):
        return RedirectResponse("/#/login?next=share", status_code=303)
    # the PWA re-shares from its own page; nothing is stored server-side without the SW
    return RedirectResponse("/#/share?fallback=1", status_code=303)


class ClientErrorIn(Schema):
    """An error the app showed to a listener: its words, and the page it was shown on."""

    text: str = Field(max_length=500)
    page: str = Field(default="", max_length=200)


@router.post("/api/system/client-error")
async def client_error(body: ClientErrorIn, request: Request, user: User = Depends(current_user)) -> OkOut:
    """Written to the Hub's log: who saw which error where, and in what browser. Nothing else is done with it."""
    log.warning("shown to %s on %s: %s | %s", user.nd_username, body.page or "/", body.text,
                (request.headers.get("user-agent") or "")[:160], extra={"user_id": user.id})
    return OkOut()



class ClientStartupIn(Schema):
    """How long the app took to open on a device, by its steps (ms since the tap that opened it)."""

    steps: dict[str, float | int | str | bool | None] = Field(default_factory=dict, max_length=40)
    slow: list[list[float | int | str]] = Field(default_factory=list, max_length=12)  # [what, start, took, bytes]


@router.post("/api/system/client-startup")
async def client_startup(body: ClientStartupIn, request: Request, user: User = Depends(current_user)) -> OkOut:
    """Written to the Hub's log, as a client error is: what a phone shows that a computer does not (the app opening
    slowly there), read with `scripts/diag.py logs --contains "opened on"`. Nothing else is done with it."""
    log.info("opened on %s: %s | slow: %s | %s", user.nd_username, json.dumps(body.steps, ensure_ascii=False),
             json.dumps(body.slow, ensure_ascii=False)[:1500], (request.headers.get("user-agent") or "")[:160],
             extra={"user_id": user.id})
    return OkOut()


class ClientPagesIn(Schema):
    """How long pages took to fill after they were opened (`web/src/lib/pageTiming.ts`), a few at a time."""

    pages: list[dict[str, Any]] = Field(default_factory=list, max_length=30)


@router.post("/api/system/client-pages")
async def client_pages(body: ClientPagesIn, request: Request, user: User = Depends(current_user)) -> OkOut:
    """Written to the Hub's log: read with `scripts/diag.py logs --contains "pages on"`. Nothing else is done."""
    log.info("pages on %s: %s | %s", user.nd_username, json.dumps(body.pages, ensure_ascii=False)[:4000],
             (request.headers.get("user-agent") or "")[:120], extra={"user_id": user.id})
    return OkOut()


class ClientPlayerIn(Schema):
    """A track that played for a moment and gave way with nobody touching anything (`web/src/lib/listen.ts`
    `noteReplaced`): why the player started the next one, on what device."""
    note: dict[str, Any] = Field(default_factory=dict)


@router.post("/api/system/client-player")
async def client_player(body: ClientPlayerIn, request: Request, user: User = Depends(current_user)) -> OkOut:
    """Written to the Hub's log: read with `scripts/diag.py logs --contains "player on"`. Nothing else is done."""
    log.info("player on %s: %s | %s", user.nd_username, json.dumps(body.note, ensure_ascii=False)[:2000],
             (request.headers.get("user-agent") or "")[:120], extra={"user_id": user.id})
    return OkOut()


class BackgroundPolicyOut(Schema):
    mode: background_policy.PolicyMode
    start_hour: int
    end_hour: int
    active_now: bool
    timezone: str
    note: str | None = None


class BackgroundPolicyIn(Schema):
    mode: background_policy.PolicyMode
    start_hour: int = Field(default=1, ge=0, le=23)
    end_hour: int = Field(default=8, ge=0, le=23)


def _bg_policy_out(pol: background_policy.BackgroundPolicy) -> BackgroundPolicyOut:
    active = background_policy.is_active_now(pol)
    return BackgroundPolicyOut(
        mode=pol.mode,
        start_hour=pol.start_hour,
        end_hour=pol.end_hour,
        active_now=active,
        timezone=background_policy.timezone_name(),
        note=None if active else background_policy.pause_note(pol),
    )


@router.get("/api/system/background-policy", response_model=BackgroundPolicyOut)
async def get_background_policy(
    user: User = Depends(admin_user),
    s: AsyncSession = Depends(get_session, scope="function"),
) -> BackgroundPolicyOut:
    return _bg_policy_out(await background_policy.read(s))


@router.put("/api/system/background-policy", response_model=BackgroundPolicyOut)
async def put_background_policy(
    body: BackgroundPolicyIn,
    user: User = Depends(admin_user),
    s: AsyncSession = Depends(get_session, scope="function"),
) -> BackgroundPolicyOut:
    pol = await background_policy.save(s, mode=body.mode, start_hour=body.start_hour, end_hour=body.end_hour)
    return _bg_policy_out(pol)


_ACTIVE_DL_STATUSES = ("queued", "searching", "downloading", "tagging", "importing")
_REVIEW_DL_STATUSES = ("needs_review", "failed")


def _is_direct_local_request(request: Request) -> bool:
    """Allow only direct local host requests (e.g. Windows tray monitor -> 127.0.0.1:4381), never proxied/public ones."""
    if any(h in request.headers for h in ("x-forwarded-for", "x-forwarded-proto", "x-forwarded-host")):
        return False
    host = (request.headers.get("host") or "").strip().lower()
    hostname = host.split(":", 1)[0]
    if hostname not in ("127.0.0.1", "localhost", "[::1]", "::1"):
        return False
    client_host = request.client.host if request.client else ""
    try:
        ip = ipaddress.ip_address(client_host)
    except ValueError:
        return False
    return ip.is_loopback or ip.is_private


class TrayNowPlayingOut(Schema):
    playing: bool = False
    title: str
    artist: str = ""
    album: str | None = None
    position_s: float = 0.0
    duration_s: float | None = None
    started_at_ms: int | None = None
    ends_at_ms: int | None = None


class TraySummaryOut(Schema):
    ok: bool = True
    navidrome: bool
    active_downloads: int
    review_downloads: int
    background_policy: BackgroundPolicyOut
    web_build: str | None = None
    now_playing: TrayNowPlayingOut | None = None


@router.get("/api/system/tray-summary", response_model=TraySummaryOut, include_in_schema=False)
async def tray_summary(
    request: Request,
    s: AsyncSession = Depends(get_session, scope="function"),
) -> TraySummaryOut:
    if not _is_direct_local_request(request):
        raise HTTPException(status_code=403, detail="Localhost only")
    nav_task = asyncio.create_task(_navidrome_ok())
    try:
        pol = await background_policy.read(s)
        by_status = await download_status_counts(s, _ACTIVE_DL_STATUSES + _REVIEW_DL_STATUSES)
        admin_ids = set((await s.scalars(select(User.id).where(User.is_admin))).all())
        nav_ok = await nav_task
    finally:
        if not nav_task.done():
            nav_task.cancel()
    live = now_playing.latest_live_for_tray(admin_ids)
    return TraySummaryOut(
        ok=True,
        navidrome=nav_ok,
        active_downloads=sum(by_status.get(st, 0) for st in _ACTIVE_DL_STATUSES),
        review_downloads=sum(by_status.get(st, 0) for st in _REVIEW_DL_STATUSES),
        background_policy=_bg_policy_out(pol),
        web_build=web_build(get_settings().static_dir),
        now_playing=TrayNowPlayingOut(**live) if live else None,
    )


def _require_host_guard(request: Request) -> None:
    ok = host_guard.token_valid(request.headers.get("authorization"))
    if ok is None:
        raise HTTPException(404, "Not Found")
    if not ok:
        raise HTTPException(401, "Нужен токен host-guard")


class HostStateIn(Schema):
    state: host_guard.HostMode
    unload_ai: bool = False
    reason: str = Field(default="", max_length=120)
    ttl_s: float = Field(default=120.0, ge=5.0, le=600.0)


class HostStateOut(Schema):
    ok: bool = True
    paused: bool
    state: Literal["idle", "active", "gaming"]
    reason: str = ""
    remaining_s: float = 0.0
    ollama_loaded: list[str] = Field(default_factory=list)
    ollama_cpu_models: list[str] = Field(default_factory=list)
    unloaded: list[str] = Field(default_factory=list)


@router.get("/api/system/host-state", response_model=HostStateOut, include_in_schema=False,
            dependencies=[Depends(_require_host_guard)])
async def get_host_state() -> HostStateOut:
    snap = host_guard.snapshot()
    loaded, cpu_models = await host_guard.loaded_models_info()
    return HostStateOut(
        paused=snap.paused,
        state=snap.state,
        reason=snap.reason,
        remaining_s=snap.remaining_s,
        ollama_loaded=loaded,
        ollama_cpu_models=cpu_models,
    )


@router.post("/api/system/host-state", response_model=HostStateOut, include_in_schema=False,
             dependencies=[Depends(_require_host_guard)])
async def set_host_state(body: HostStateIn, s: AsyncSession = Depends(get_session, scope="function")) -> HostStateOut:
    unloaded = await host_guard.update(
        s, state=body.state, ttl_s=body.ttl_s, reason=body.reason, unload_ai=body.unload_ai,
    )
    await s.commit()
    snap = host_guard.snapshot()
    loaded, cpu_models = await host_guard.loaded_models_info()
    return HostStateOut(
        paused=snap.paused,
        state=snap.state,
        reason=snap.reason,
        remaining_s=snap.remaining_s,
        ollama_loaded=loaded,
        ollama_cpu_models=cpu_models,
        unloaded=unloaded,
    )
