"""Worker-only FastAPI entrypoint (`uvicorn app.api.main_worker:app`).

Runs the job queue (`JOB_MODULES`), all scheduled background loops, the healthcheck (`/api/ping`), and the
internal `/api/telegram/*` router (which shares the `aiogram` runtime with `telegram_chats.poll()`).
"""

from __future__ import annotations

import asyncio
import contextvars
import logging
from contextlib import asynccontextmanager

from fastapi import APIRouter, FastAPI, Response

from app import db, playlists_mirror, telegram_chats
from app import tags as track_tags
from app import version as hub_version
from app.api import telegram as telegram_router_mod
from app.api.app_common import mount_http, start_common, stop_common
from app.artist_pages import loop as artist_pages_loop
from app.audio_features import loop as audio_features_loop
from app.backup import restore as backup_restore
from app.backup import service as backup_service
from app.catalog import discography_pages
from app.checks import probes
from app.checks.probes import loop as checks_loop
from app.config import get_settings
from app.db import session_scope
from app.for_you import loop as for_you_loop
from app.genres import loop as genres_loop
from app.grey_tracks import loop as grey_tracks_loop
from app.housekeeping import scheduler_loop
from app.imports import core as imports_core
from app.imports import import_create, import_fetch
from app.imports.import_state import recovery_loop, resume_orphaned
from app.jobs import artists as artist_jobs
from app.jobs import download_covers, downloads, nd_scan, vocal_align
from app.jobs.download_covers import owe_missing_covers
from app.jobs.downloads import recover_interrupted
from app.jobs.queue import WorkerPool, recover_stale
from app.library import artists as artist_names
from app.library.acoustic import loop as doubles_loop
from app.library.cards import keep_fresh
from app.library.loudness import loop as loudness_loop
from app.library.tracks import fold_known
from app.listenbrainz import loop as listenbrainz_loop
from app.lyrics import service as lyrics_service
from app.lyrics.bg_translate import loop as lyrics_translate_loop
from app.mixes import core as mixes_core
from app.mixes import discover
from app.mixes.core import schedule_loop
from app.mixes.discover import loop as discoveries_loop
from app.moods import loop as moods_loop
from app.outbound import set_purpose
from app.playlists_mirror import loop as playlists_loop
from app.plays import scrobbles_loop
from app.releases import loop as releases_loop
from app.tidy import ai_flush, lyric_sources, recordings, scan_wrong_audio, spotify_isrc
from app.uncensor_audio import loop as uncensor_loop
from app.updates import loop as updates_loop
from app.vocal import loop as vocal_loop

log = logging.getLogger("app")

# Importing each job module registers its `@handler(...)` callbacks on `app.jobs.queue`.
JOB_MODULES = (backup_restore, backup_service, discography_pages, probes, imports_core, import_create, import_fetch,
               artist_jobs, downloads, download_covers, nd_scan, mixes_core, discover, playlists_mirror, lyric_sources,
               lyrics_service, recordings, spotify_isrc, vocal_align)

_ping_router = APIRouter()


@_ping_router.get("/api/ping", include_in_schema=False)
async def ping() -> Response:
    return Response(status_code=204, headers={"Cache-Control": "no-store"})


def _loop_task(coro, name: str) -> asyncio.Task:
    ctx = contextvars.copy_context()
    ctx.run(set_purpose, f"loop {name}")
    return asyncio.create_task(coro, name=name, context=ctx)


async def _sync_tags() -> None:
    try:
        async with db.session_scope() as s:
            await track_tags.sync(s)
    except Exception:
        log.exception("tags: the sync at start failed")


async def start_worker_tasks(pool: WorkerPool) -> list[asyncio.Task]:
    s = get_settings()
    async with session_scope() as names_s:
        await artist_names.seed(names_s)
    tasks: list[asyncio.Task] = []
    if s.disable_background:
        return tasks
    n = await recover_stale()
    if n:
        log.info("re-queued %s interrupted jobs", n)
    if n := await recover_interrupted():
        log.info("re-queued %s interrupted downloads", n)
    if n := await resume_orphaned():
        log.info("resumed %s interrupted transfers", n)
    pool.start()
    tasks.append(_loop_task(recovery_loop(), "import-recovery"))
    tasks.append(_loop_task(scheduler_loop(), "scheduler"))
    tasks.append(_loop_task(scrobbles_loop(), "scrobbles"))
    tasks.append(_loop_task(keep_fresh(), "track-cards"))
    tasks.append(_loop_task(schedule_loop(), "mixes"))
    tasks.append(_loop_task(releases_loop(), "releases"))
    tasks.append(_loop_task(playlists_loop(), "playlists"))
    tasks.append(_loop_task(discoveries_loop(), "discoveries"))
    tasks.append(_loop_task(for_you_loop(), "for_you"))
    tasks.append(_loop_task(listenbrainz_loop(), "listenbrainz"))
    if s.telegram_bot_token.strip():
        tasks.append(_loop_task(telegram_chats.poll(), "telegram"))
    tasks.append(_loop_task(_sync_tags(), "tags"))
    tasks.append(_loop_task(genres_loop(), "genres"))
    tasks.append(_loop_task(grey_tracks_loop(), "grey-tracks"))
    tasks.append(_loop_task(moods_loop(), "moods"))
    tasks.append(_loop_task(audio_features_loop(), "audio-features"))
    tasks.append(_loop_task(loudness_loop(), "loudness-scan"))
    tasks.append(_loop_task(vocal_loop(), "vocal"))
    tasks.append(_loop_task(uncensor_loop(), "uncensor-audio"))
    tasks.append(_loop_task(ai_flush.loop(), "tidy-ai-flush"))
    tasks.append(_loop_task(scan_wrong_audio.loop(), "wrong-audio"))
    tasks.append(_loop_task(lyrics_translate_loop(), "lyrics-translate"))
    tasks.append(_loop_task(artist_pages_loop(), "artist-pages"))

    async def fold_stubs() -> None:
        if folded := await fold_known():
            log.info("folded %s tracks without a file into the library's tracks of their songs", folded)
        if owed := await owe_missing_covers():
            log.info("%s albums without a picture asked for the catalog's again", owed)

    tasks.append(asyncio.create_task(fold_stubs(), name="fold-stubs"))
    tasks.append(_loop_task(doubles_loop(), "doubles"))
    tasks.append(_loop_task(updates_loop(), "updates"))
    tasks.append(_loop_task(checks_loop(), "service-checks"))
    return tasks


@asynccontextmanager
async def lifespan(app: FastAPI):
    s = get_settings()
    await start_common(s, sweeping=True)
    pool = WorkerPool(s.cfg.jobs.workers)
    tasks = await start_worker_tasks(pool)
    log.info("hub %s (%s) started (%s)", hub_version.version(), hub_version.build()["commit"] or "?", s.hub_role)
    try:
        yield
    finally:
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await pool.stop()
        await stop_common()


def create_worker_app() -> FastAPI:
    application = FastAPI(
        title="HomeMusic Hub Worker",
        version=hub_version.version(),
        lifespan=lifespan,
        docs_url=None,
        openapi_url=None,
        redoc_url=None,
    )
    mount_http(application, (_ping_router, telegram_router_mod.router), with_spa=False)
    return application


app = create_worker_app()
