"""Gradual background lyrics translation and upgrade worker with GPU/game/embedder coordination.

Runs on the worker process (`hub-worker`). Keeps existing translations intact and served while slowly:
1. Upgrading outdated translations (`provider != 'llm'` or `model != active_model` or `prompt_ver < PROMPT_VERSION`),
   preserving any hand-edited lines (`edited_json`).
2. Translating remaining foreign-language library lyrics into `LYRICS_TRANSLATE_TARGET` (default `ru`).

When the lyrics LLM is local (Ollama), the worker checks `embedder` and live GPU status (`nvidia-smi` + Ollama
`/api/ps`) before every track: it waits while `embedder` analyzes audio and immediately evicts the Ollama model
(`keep_alive: 0`) if a game or other heavy GPU application starts.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Literal

from sqlalchemy import and_, exists, func, not_, or_, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from app import activity, background_policy, host_guard, relay
from app.ai import llm as ai_llm
from app.config import get_settings
from app.db import session_scope
from app.events import bus
from app.lyrics import translate, translations
from app.mixes import embedder
from app.models.base import utcnow
from app.models.library import Track
from app.models.lyrics import Lyrics, LyricsTranslation
from app.models.plays import PlayEvent
from app.models.system import AppSetting
from app.tidy.audio_status import LIVE_KEY as AUDIO_LIVE_KEY

log = logging.getLogger(__name__)

BG_CFG_KEY = "lyrics_translate_bg"
BG_LIVE_KEY = "lyrics_translate_live"
EVENT = "lyrics_translate"

# GPU safety thresholds for local Ollama background work (MiB / %)
MAX_OTHER_GPU_MB = 2500
MAX_IDLE_GPU_UTIL = 40
MIN_FREE_GPU_MB_BEFORE_LOAD = 8500

LiveState = Literal[
    "working",
    "waiting_embedder",
    "paused_gpu",
    "waiting_model",
    "paused_user",
    "done",
    "idle",
    "off",
]

# Track signatures already confirmed to be in the target language or have no translatable text.
_skip_sigs: set[tuple[int, str, str]] = set()
# Tracks that failed translation repeatedly in this session (avoid spinning on a broken text).
_failed_until: dict[tuple[int, str], datetime] = {}
# True only after this background worker has loaded Ollama itself — never evict a user's on-demand translation.
_bg_loaded = False
_wake_event: asyncio.Event | None = None


def wake() -> None:
    if _wake_event is not None:
        _wake_event.set()


host_guard.on_resume(wake)


def request_wake() -> None:
    """Wake the background translation loop (locally and in the worker process)."""
    wake()
    relay.send("translate_wake")


@relay.on("translate_wake")
def _on_translate_wake(_msg: dict[str, object]) -> None:
    wake()


async def _sleep_or_wake(seconds: float) -> None:
    global _wake_event
    if _wake_event is None:
        _wake_event = asyncio.Event()
    _wake_event.clear()
    with contextlib.suppress(TimeoutError):
        await asyncio.wait_for(_wake_event.wait(), timeout=seconds)


@dataclass(frozen=True)
class BgStatus:
    configured: bool
    enabled: bool
    is_local: bool
    model: str
    target: str
    state: LiveState
    note: str | None
    current_artist: str | None
    current_title: str | None
    fresh: int
    outdated: int
    untranslated: int
    total: int
    rate_per_hour: float | None
    eta_minutes: int | None
    last_at: datetime | None


def _default_enabled() -> bool:
    if not ai_llm.lyrics_configured():
        return False
    base_url, _, _, _ = ai_llm.lyrics_config()
    return ai_llm.is_local(base_url)


async def is_enabled(s: AsyncSession) -> bool:
    row = await s.get(AppSetting, BG_CFG_KEY)
    if row is not None and isinstance(row.value_json, dict) and "enabled" in row.value_json:
        return bool(row.value_json["enabled"])
    return _default_enabled()


async def set_enabled(s: AsyncSession, enabled: bool) -> bool:
    row = await s.get(AppSetting, BG_CFG_KEY)
    payload = {"enabled": bool(enabled)}
    if row is None:
        s.add(AppSetting(key=BG_CFG_KEY, value_json=payload))
    else:
        row.value_json = payload
    if not enabled:
        base_url, _, model, _ = ai_llm.lyrics_config()
        if ai_llm.is_local(base_url) and model:
            await ai_llm.unload_ollama(base_url, model)
    return bool(enabled)


async def set_live(
    state: LiveState,
    *,
    artist: str | None = None,
    title: str | None = None,
    note: str | None = None,
) -> None:
    payload: dict[str, object] = {
        "state": state,
        "artist": artist,
        "title": title,
        "note": note,
        "updated_at": utcnow().isoformat(),
    }
    async with session_scope() as s:
        row = await s.get(AppSetting, BG_LIVE_KEY)
        if row is None:
            s.add(AppSetting(key=BG_LIVE_KEY, value_json=payload))
        else:
            row.value_json = payload
    bus.broadcast(EVENT, payload)


def _fresh_filter(target: str, model: str, tbl: type[LyricsTranslation] = LyricsTranslation):
    return and_(
        tbl.lang == target,
        tbl.provider == "llm",
        tbl.model == model,
        tbl.prompt_ver >= translate.PROMPT_VERSION,
    )


def _foreign_sql_filter(target: str):
    """Fast SQL pre-filter for tracks whose active lyrics are likely not already in `target`."""
    base = and_(
        Lyrics.kind != "none",
        func.coalesce(Lyrics.source, "") != "instrumental",
        func.coalesce(Lyrics.search_text, "") != "",
    )
    if target == "ru":
        # Match `translate.detect()`'s 60% Cyrillic threshold (while keeping Ukrainian `іїєґ` as foreign for Russian).
        text = func.coalesce(Lyrics.search_text, "")
        cyr = func.length(func.regexp_replace(text, "[^а-яА-ЯёЁ]", "", "g"))
        uk = func.length(func.regexp_replace(text, "[^іїєґІЇЄҐ]", "", "g"))
        alpha = func.length(func.regexp_replace(text, "[^[:alpha:]]", "", "g"))
        return and_(base, alpha > 0, or_(cyr * 10 < alpha * 6, uk >= 3))
    return base


async def _audio_intel_working() -> bool:
    async with session_scope() as s:
        row = await s.get(AppSetting, AUDIO_LIVE_KEY)
        if row is None or not isinstance(row.value_json, dict):
            return False
        if row.value_json.get("state") != "working":
            return False
        updated_raw = row.value_json.get("updated_at")
        if not isinstance(updated_raw, str) or not updated_raw:
            return False
        try:
            updated_at = datetime.fromisoformat(updated_raw)
        except ValueError:
            return False
        return (utcnow() - updated_at) <= timedelta(minutes=3)


async def _unload_if_ours(base_url: str, model: str, *, reason: str) -> None:
    """Evict the local Ollama model only if this background worker loaded it."""
    global _bg_loaded
    if not _bg_loaded:
        return
    if await ai_llm.ollama_vram_mb(base_url) > 0:
        log.info("bg_translate: %s — unloading %s", reason, model)
        await ai_llm.unload_ollama(base_url, model)
    _bg_loaded = False


async def check_gpu_ready(base_url: str, model: str) -> tuple[LiveState | None, str | None]:
    """Verify local Ollama + GPU are free (no audio analysis, no game/3D workload).

    Returns `(None, None)` when safe to translate, or `(pause_state, note)` otherwise.
    """
    if not ai_llm.is_local(base_url):
        return None, None

    if host_guard.paused():
        await _unload_if_ours(base_url, model, reason="host PC active")
        return "paused_gpu", "ПК занят — фоновый перевод на паузе"

    has_model = await ai_llm.ollama_has_model(base_url, model)
    if has_model is None:
        return "waiting_model", "Нет связи с локальным сервером Ollama"
    if not has_model:
        return "waiting_model", f"Модель {model} ещё не загружена в Ollama"

    if await _audio_intel_working():
        await _unload_if_ours(base_url, model, reason="audio intel active")
        return "waiting_embedder", "Ждёт завершения анализа аудио на GPU"

    if embedder.configured():
        try:
            async with embedder.EmbedderClient() as client:
                health = await client.health()
        except embedder.EmbedderDown:
            health = None
        if isinstance(health, dict):
            raw_q = health.get("queue")
            q = raw_q if isinstance(raw_q, dict) else {}
            embedder_busy = (
                bool(health.get("loaded"))
                or bool(health.get("vocal_loaded"))
                or bool(health.get("vocal_busy"))
                or int(q.get("queued") or 0) > 0
                or int(q.get("running") or 0) > 0
            )
            if embedder_busy:
                await _unload_if_ours(base_url, model, reason="embedder busy")
                return "waiting_embedder", "Ждёт освобождения GPU от анализа аудио"

            gpu = health.get("gpu")
            if isinstance(gpu, dict):
                used_mb = int(gpu.get("used_mb") or 0)
                free_mb = int(gpu.get("free_mb") or 0)
                util_pct = int(gpu.get("util_pct") or 0)
                ollama_mb = await ai_llm.ollama_vram_mb(base_url)
                other_mb = max(0, used_mb - ollama_mb)
                if (
                    other_mb > MAX_OTHER_GPU_MB
                    or util_pct > MAX_IDLE_GPU_UTIL
                    or (ollama_mb == 0 and free_mb < MIN_FREE_GPU_MB_BEFORE_LOAD)
                ):
                    await _unload_if_ours(
                        base_url,
                        model,
                        reason=f"yielding GPU (other={other_mb}MB util={util_pct}% free={free_mb}MB)",
                    )
                    return "paused_gpu", "Видеокарта занята — модель выгружена, перевод продолжится автоматически"
    return None, None


async def _pick_next(s: AsyncSession, target: str, model: str) -> tuple[int, bool] | None:
    """Return `(track_id, is_upgrade)` for the highest-priority track needing translation, or None."""
    now = utcnow()
    activity = (
        select(PlayEvent.track_id, func.max(PlayEvent.ts).label("last_ts"))
        .where(PlayEvent.track_id.is_not(None), PlayEvent.kind.in_(("like", "finish", "start")))
        .group_by(PlayEvent.track_id)
        .subquery()
    )

    # 1. Existing outdated translations first (liked / recently played at the top).
    lt_fresh = aliased(LyricsTranslation)
    has_fresh = exists(
        select(lt_fresh.track_id).where(
            lt_fresh.track_id == Lyrics.track_id,
            _fresh_filter(target, model, lt_fresh),
        )
    )
    stale_rows = (
        await s.execute(
            select(Lyrics.track_id)
            .join(
                LyricsTranslation,
                and_(
                    LyricsTranslation.track_id == Lyrics.track_id,
                    LyricsTranslation.lang == target,
                ),
            )
            .outerjoin(activity, activity.c.track_id == Lyrics.track_id)
            .where(
                Lyrics.kind != "none",
                not_(has_fresh),
                or_(
                    LyricsTranslation.provider != "llm",
                    LyricsTranslation.model.is_(None),
                    LyricsTranslation.model != model,
                    LyricsTranslation.prompt_ver < translate.PROMPT_VERSION,
                ),
            )
            .order_by(
                activity.c.last_ts.desc().nulls_last(),
                LyricsTranslation.updated_at.desc(),
                Lyrics.track_id.desc(),
            )
            .limit(40)
        )
    ).scalars().all()
    for tid in dict.fromkeys(stale_rows):
        until = _failed_until.get((tid, target))
        if until is not None and until > now:
            continue
        lyr = await s.get(Lyrics, tid)
        lines = translations.source_lines(lyr)
        if not any(x.strip() for x in lines):
            continue
        sig = translations.sig_of(lines)
        if (tid, target, sig) in _skip_sigs:
            continue
        return tid, True

    # 2. Foreign tracks with lyrics that have never been translated into `target`.
    has_any = exists(
        select(LyricsTranslation.track_id).where(
            LyricsTranslation.track_id == Lyrics.track_id,
            LyricsTranslation.lang == target,
        )
    )
    new_rows = (
        await s.execute(
            select(Lyrics.track_id)
            .outerjoin(activity, activity.c.track_id == Lyrics.track_id)
            .where(_foreign_sql_filter(target), not_(has_any))
            .order_by(activity.c.last_ts.desc().nulls_last(), Lyrics.track_id.desc())
            .limit(80)
        )
    ).scalars().all()
    for tid in new_rows:
        until = _failed_until.get((tid, target))
        if until is not None and until > now:
            continue
        lyr = await s.get(Lyrics, tid)
        lines = translations.source_lines(lyr)
        text = "\n".join(lines)
        if not any(ch.isalpha() for ch in text):
            _skip_sigs.add((tid, target, translations.sig_of(lines)))
            continue
        sig = translations.sig_of(lines)
        if (tid, target, sig) in _skip_sigs:
            continue
        if translate.detect(text) == target:
            _skip_sigs.add((tid, target, sig))
            continue
        return tid, False
    return None


async def translate_one(track_id: int, target: str, *, is_upgrade: bool) -> bool:
    """Translate or upgrade one track's lyrics, preserving hand edits."""
    async with session_scope() as s:
        track = await s.get(Track, track_id)
        lyr = await s.get(Lyrics, track_id)
        if track is None or lyr is None or lyr.kind == "none":
            return False
        lines = translations.source_lines(lyr)
        text = "\n".join(lines)
        sig = translations.sig_of(lines)
        if not any(ch.isalpha() for ch in text) or translate.detect(text) == target:
            _skip_sigs.add((track_id, target, sig))
            return False
        artist, title = track.artist, track.title

    await set_live("working", artist=artist, title=title)
    async with session_scope() as s:
        track = await s.get(Track, track_id)
        if track is None:
            return False
        res = await host_guard.run_interruptible(
            translations.get(
                s,
                track,
                target,
                force=True,
                provider="llm" if is_upgrade else None,
            )
        )
        return res.status == "ready"


async def snapshot(s: AsyncSession) -> BgStatus:
    """Compute live progress and GPU status for Settings -> Тексты и перевод."""
    cfg = get_settings()
    configured = ai_llm.lyrics_configured(cfg)
    base_url, _, model, _ = ai_llm.lyrics_config(cfg)
    local = bool(base_url) and ai_llm.is_local(base_url)
    target = cfg.lyrics_translate_target if cfg.lyrics_translate_target in translate.LANGS else "ru"
    enabled = await is_enabled(s) if configured else False
    now = utcnow()

    fresh = 0
    outdated = 0
    untranslated = 0
    rate_per_hour: float | None = None
    eta_minutes: int | None = None
    last_at: datetime | None = None

    if configured and model:
        fresh_exists = exists(
            select(LyricsTranslation.track_id).where(
                LyricsTranslation.track_id == Lyrics.track_id,
                _fresh_filter(target, model),
            )
        )
        any_exists = exists(
            select(LyricsTranslation.track_id).where(
                LyricsTranslation.track_id == Lyrics.track_id,
                LyricsTranslation.lang == target,
            )
        )
        fresh = int(
            await s.scalar(select(func.count(Lyrics.track_id)).where(Lyrics.kind != "none", fresh_exists)) or 0
        )
        outdated = int(
            await s.scalar(
                select(func.count(Lyrics.track_id)).where(Lyrics.kind != "none", any_exists, not_(fresh_exists))
            )
            or 0
        )
        untranslated = int(
            await s.scalar(
                select(func.count(Lyrics.track_id)).where(_foreign_sql_filter(target), not_(any_exists))
            )
            or 0
        )

        window_start = now - timedelta(minutes=60)
        recent_row = (
            await s.execute(
                select(
                    func.count(LyricsTranslation.track_id),
                    func.min(LyricsTranslation.updated_at),
                    func.max(LyricsTranslation.updated_at),
                ).where(
                    _fresh_filter(target, model),
                    LyricsTranslation.updated_at >= window_start,
                )
            )
        ).one()
        recent_cnt = int(recent_row[0] or 0)
        recent_min: datetime | None = recent_row[1]
        recent_max: datetime | None = recent_row[2]
        last_at = await s.scalar(select(func.max(LyricsTranslation.updated_at)).where(_fresh_filter(target, model)))
        if recent_cnt >= 2 and recent_min is not None and recent_max is not None:
            span_s = max((now - recent_min).total_seconds(), (recent_max - recent_min).total_seconds(), 120.0)
            rate = recent_cnt * 3600.0 / span_s
            rate_per_hour = round(rate, 1)
            remaining = outdated + untranslated
            if remaining > 0 and rate > 0.1:
                eta_minutes = max(1, round((remaining / rate) * 60.0))

    total = fresh + outdated + untranslated
    live_row = await s.get(AppSetting, BG_LIVE_KEY)
    live = dict(live_row.value_json) if live_row is not None and isinstance(live_row.value_json, dict) else {}
    updated_raw = live.get("updated_at")
    updated_at: datetime | None = None
    if isinstance(updated_raw, str) and updated_raw:
        try:
            updated_at = datetime.fromisoformat(updated_raw)
        except ValueError:
            updated_at = None

    current_artist: str | None = None
    current_title: str | None = None
    note: str | None = None
    state: LiveState = "off"

    if not configured:
        state = "off"
    elif not enabled:
        state = "paused_user"
        note = "Фоновый перевод на паузе — переводы по кнопке в плеере работают как обычно"
    elif total > 0 and outdated == 0 and untranslated == 0:
        state = "done"
    else:
        raw_state = str(live.get("state") or "")
        fresh_work = updated_at is not None and (now - updated_at) <= timedelta(minutes=5)
        fresh_status = updated_at is not None and (now - updated_at) <= timedelta(minutes=10)
        if raw_state == "working" and fresh_work:
            state = "working"
            current_artist = str(live.get("artist") or "") or None
            current_title = str(live.get("title") or "") or None
        elif raw_state == "waiting_embedder" and fresh_status:
            state = "waiting_embedder"
            note = str(live.get("note") or "") or None
        elif raw_state == "paused_gpu" and fresh_status:
            state = "paused_gpu"
            note = str(live.get("note") or "") or None
        elif raw_state == "waiting_model" and fresh_status:
            state = "waiting_model"
            note = str(live.get("note") or "") or None
        else:
            state = "idle"
            if fresh_status and isinstance(live.get("note"), str) and live["note"]:
                note = live["note"]

    return BgStatus(
        configured=configured,
        enabled=enabled,
        is_local=local,
        model=model if configured else "",
        target=target,
        state=state,
        note=note,
        current_artist=current_artist,
        current_title=current_title,
        fresh=fresh,
        outdated=outdated,
        untranslated=untranslated,
        total=total,
        rate_per_hour=rate_per_hour,
        eta_minutes=eta_minutes,
        last_at=last_at,
    )


async def loop() -> None:
    """Background loop slowly translating and upgrading library lyrics whenever the GPU is free."""
    global _wake_event
    _wake_event = asyncio.Event()
    background_policy.register_wake(wake)
    await _sleep_or_wake(30)
    while True:
        delay = 60
        try:
            cfg = get_settings()
            if not ai_llm.lyrics_configured(cfg):
                await _sleep_or_wake(300)
                continue
            base_url, _, model, _ = ai_llm.lyrics_config(cfg)
            target = cfg.lyrics_translate_target if cfg.lyrics_translate_target in translate.LANGS else "ru"

            async with session_scope() as s:
                enabled = await is_enabled(s)
            if not enabled:
                await set_live("paused_user")
                await _sleep_or_wake(60)
                continue

            pol = await background_policy.current()
            if not background_policy.is_active_now(pol):
                if ai_llm.is_local(base_url):
                    await _unload_if_ours(base_url, model, reason="outside background schedule window")
                await set_live("idle", note=background_policy.pause_note(pol))
                await _sleep_or_wake(min(300.0, background_policy.seconds_until_window(pol)))
                continue

            pause_state, note = await check_gpu_ready(base_url, model)
            if pause_state is not None:
                await set_live(pause_state, note=note)
                await _sleep_or_wake(60)
                continue

            async with session_scope() as s:
                picked = await _pick_next(s, target, model)
            if picked is None:
                if ai_llm.is_local(base_url):
                    await _unload_if_ours(base_url, model, reason="all translations up to date")
                await set_live("done")
                await _sleep_or_wake(600)
                continue

            track_id, is_upgrade = picked
            try:
                if ai_llm.is_local(base_url):
                    global _bg_loaded
                    _bg_loaded = True
                ok = await translate_one(track_id, target, is_upgrade=is_upgrade)
                if ok:
                    delay = 20 if activity.listening() else 8
                else:
                    delay = 15
            except host_guard.HostPaused:
                await set_live("paused_gpu", note="ПК занят — фоновый перевод на паузе")
                delay = 60
            except translate.TranslateError as e:
                log.info("bg_translate: track %s failed (%s), cooling down", track_id, e)
                _failed_until[(track_id, target)] = utcnow() + timedelta(hours=6)
                await set_live("idle", note=str(e))
                delay = 30
        except asyncio.CancelledError:
            raise
        except (OSError, RuntimeError, ValueError, SQLAlchemyError):
            log.exception("bg_translate loop failed")
            await set_live("idle")
            delay = 120
        await _sleep_or_wake(delay)
