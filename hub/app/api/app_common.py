"""Shared ASGI middleware, static SPA mounting and common lifecycle hooks for API, worker and combined entrypoints."""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Sequence

from fastapi import APIRouter, FastAPI, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from starlette.responses import Response
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app import checks, db, host_guard, outbound, relay, staging
from app.catalog import namesakes
from app.config import Settings, get_settings
from app.etag import ETagMiddleware
from app.logging_setup import log_file, setup_logging
from app.outbound import PurposeMiddleware
from app.services import svc
from app.timings import TimingMiddleware
from app.watchdog import watchdog

log = logging.getLogger("app")


class ForGood(StaticFiles):
    """The app's files under `/assets`: each build's names carry a hash of what is in them, so a file of a name is
    that file for good — kept by the browser for a year, never asked about again."""

    async def get_response(self, path: str, scope: Scope) -> Response:
        response = await super().get_response(path, scope)
        if response.status_code == 200:
            response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        return response


class HubMark:
    """Every answer of the Hub says it is the Hub's (`X-HomeMusic-Hub`)."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def marked(message: Message) -> None:
            if message["type"] == "http.response.start":
                message["headers"] = [*message.get("headers", []), (b"x-homemusic-hub", b"1")]
            await send(message)

        await self.app(scope, receive, marked)


async def start_common(s: Settings, *, sweeping: bool) -> None:
    setup_logging(s.log_level, log_file(s.data_dir, s.hub_role))
    for d in (s.library_dir, s.staging_dir, s.trash_dir, s.backups_dir):
        d.mkdir(parents=True, exist_ok=True)
    await asyncio.to_thread(staging.move_old)
    await asyncio.to_thread(db.run_migrations)
    db.init_engine()
    watchdog.start()
    relay.start()
    await outbound.start(sweeping=sweeping)
    checks.start()
    svc.start()
    await namesakes.load()
    async with db.session_scope() as guard_s:
        await host_guard.load(guard_s)


async def stop_common() -> None:
    await svc.stop()
    await checks.stop()
    await outbound.stop()
    await relay.stop()
    await db.dispose()
    await watchdog.close()


def mount_http(app: FastAPI, routers: Sequence[APIRouter], *, with_spa: bool = True) -> None:
    for r in routers:
        app.include_router(r)

    app.add_middleware(ETagMiddleware)
    app.add_middleware(PurposeMiddleware)
    app.add_middleware(HubMark)
    app.add_middleware(TimingMiddleware)

    @app.exception_handler(Exception)
    async def unhandled(request: Request, exc: Exception) -> JSONResponse:
        log.exception("unhandled error on %s %s", request.method, request.url.path)
        return JSONResponse({"detail": "Внутренняя ошибка сервера"}, status_code=500)

    if not with_spa:
        return

    static = get_settings().static_dir
    if (static / "index.html").is_file():
        if (static / "assets").is_dir():
            app.mount("/assets", ForGood(directory=static / "assets"), name="assets")

        @app.get("/{path:path}", include_in_schema=False)
        async def spa(path: str) -> Response:
            if path.startswith("api/"):
                return JSONResponse({"detail": "Не найдено"}, status_code=404)
            f = (static / path).resolve()
            if path and f.is_file() and static.resolve() in f.parents:
                headers = {"Cache-Control": "no-cache"} if f.name in ("sw.js", "manifest.webmanifest") else None
                return FileResponse(f, headers=headers)
            return FileResponse(static / "index.html", headers={"Cache-Control": "no-cache"})
