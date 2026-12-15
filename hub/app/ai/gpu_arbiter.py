"""In-process GPU arbiter coordinating exclusive VRAM ownership between local Ollama and `embedder`.

On a single 11 GB GPU (e.g. GTX 1080 Ti), `Gemma 4 12B` (~7.8 GB VRAM) and `embedder`'s GPU models
(`BS-RoFormer + faster-whisper large-v3 + MMS_FA` at ~4.1 GB idle / ~8.7 GB peak, or `MuQ-MuLan-large` at ~3.8 GB)
cannot coexist in VRAM without spilling into WSL2/Windows shared RAM (`vmmem` blowup + slow inference / HTTP 500).

All local LLM calls (`LLMClient`, `lyrics.translate`) enter `for_ollama(...)`, and GPU `embedder` calls
(`analyze_vocal`, `analyze_vocal_bytes`, `classify`) enter `for_embedder(...)`. Multi-call Ollama passes
(like `tidy_scan`) wrap their run in `prefer_ollama()` so `vocal`/`moods`/`uncensor` yield until the whole
pass finishes instead of ping-ponging models between batches.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager

from app.config import Settings, get_settings

log = logging.getLogger(__name__)

_gpu_lock: asyncio.Lock | None = None
_ollama_sessions: int = 0
_embedder_paused_for_session: bool = False
_on_ollama_done: list[Callable[[], None]] = []

OLLAMA_EVICT_WAIT_S = 20.0
OLLAMA_EVICT_POLL_S = 0.25
EMBEDDER_UNLOAD_WAIT_S = 90.0
EMBEDDER_HANDOVER_PAUSE_S = 300.0


def _lock() -> asyncio.Lock:
    global _gpu_lock
    if _gpu_lock is None:
        _gpu_lock = asyncio.Lock()
    return _gpu_lock


def ollama_preferred() -> bool:
    """True while a multi-batch Ollama pass (e.g. `tidy_scan`) is running and background embedder loops should yield."""
    return _ollama_sessions > 0


def on_ollama_done(callback: Callable[[], None]) -> None:
    """Register a wakeup callback invoked when an `prefer_ollama()` session finishes."""
    if callback not in _on_ollama_done:
        _on_ollama_done.append(callback)


@asynccontextmanager
async def prefer_ollama() -> AsyncIterator[None]:
    """Hold GPU priority for a multi-call Ollama pass (`tidy_scan`) so `embedder` doesn't ping-pong between batches."""
    global _ollama_sessions, _embedder_paused_for_session
    from app import host_guard
    from app.mixes import embedder

    _ollama_sessions += 1
    try:
        yield
    finally:
        _ollama_sessions = max(0, _ollama_sessions - 1)
        if _ollama_sessions == 0:
            should_resume = _embedder_paused_for_session
            _embedder_paused_for_session = False
            if should_resume and not host_guard.paused() and embedder.configured():
                with contextlib.suppress(Exception):
                    async with embedder.EmbedderClient() as client:
                        await client.admin_resume()
            if not host_guard.paused():
                for cb in list(_on_ollama_done):
                    cb()


def local_ollama_urls(settings: Settings | None = None) -> list[str]:
    """Unique local Ollama origins configured in `LLM_BASE_URL` and/or `LYRICS_LLM_BASE_URL`."""
    from app.ai.llm import is_local, ollama_origin

    s = settings or get_settings()
    roots: list[str] = []
    for raw in (s.llm_base_url, s.lyrics_llm_base_url):
        url = (raw or "").strip().rstrip("/")
        if url and is_local(url):
            origin = ollama_origin(url)
            if origin not in roots:
                roots.append(origin)
    return roots


@asynccontextmanager
async def for_ollama(base_url: str, model: str = "") -> AsyncIterator[None]:
    """Acquire exclusive GPU access for a local Ollama request, unloading `embedder` first if loaded or queued."""
    global _embedder_paused_for_session
    from app import host_guard
    from app.ai.llm import is_local
    from app.mixes import embedder

    if not base_url or not is_local(base_url):
        yield
        return

    async with _lock():
        paused_embedder = False
        if embedder.configured():
            try:
                async with embedder.EmbedderClient() as client:
                    health = await client.health()
                    raw_q = health.get("queue") if isinstance(health, dict) else None
                    q = raw_q if isinstance(raw_q, dict) else {}
                    busy = isinstance(health, dict) and (
                        bool(health.get("loaded"))
                        or bool(health.get("engine_busy"))
                        or bool(health.get("vocal_loaded"))
                        or bool(health.get("vocal_busy"))
                        or int(q.get("queued") or 0) > 0
                        or int(q.get("running") or 0) > 0
                    )
                    if busy or _ollama_sessions > 0:
                        if busy:
                            log.info(
                                "gpu-arbiter: releasing embedder before Ollama %s (vocal=%s, engine=%s, q=%s)",
                                model or "llm",
                                health.get("vocal_loaded"),
                                health.get("loaded"),
                                q,
                            )
                        await client.admin_unload(
                            pause_s=EMBEDDER_HANDOVER_PAUSE_S,
                            wait=EMBEDDER_UNLOAD_WAIT_S if busy else 0.0,
                        )
                        paused_embedder = True
                        if _ollama_sessions > 0:
                            _embedder_paused_for_session = True
            except embedder.EmbedderDown as e:
                log.debug("gpu-arbiter: embedder check/unload skipped before Ollama: %s", e)
        try:
            yield
        finally:
            # Inside a `prefer_ollama()` session, keep embedder paused until the whole pass finishes.
            if paused_embedder and _ollama_sessions == 0 and not host_guard.paused() and embedder.configured():
                with contextlib.suppress(Exception):
                    async with embedder.EmbedderClient() as client:
                        await client.admin_resume()


@asynccontextmanager
async def for_embedder(reason: str = "embedder") -> AsyncIterator[None]:
    """Acquire exclusive GPU access for an `embedder` GPU call, evicting local Ollama models first."""
    from app.ai.llm import ollama_ps, ollama_vram_mb, unload_ollama

    async with _lock():
        for root in local_ollama_urls():
            models = await ollama_ps(root)
            if not models:
                continue
            names = [
                str(m.get("name") or m.get("model"))
                for m in models
                if isinstance(m, dict) and (m.get("name") or m.get("model"))
            ]
            if not names:
                continue
            log.info("gpu-arbiter: evicting Ollama %s before %s", ", ".join(names), reason)
            for name in names:
                await unload_ollama(root, name)
            deadline = time.monotonic() + OLLAMA_EVICT_WAIT_S
            while time.monotonic() < deadline:
                if await ollama_vram_mb(root) <= 0:
                    break
                await asyncio.sleep(OLLAMA_EVICT_POLL_S)
        yield


def reset_for_tests() -> None:
    """Clear lock and session state between tests."""
    global _gpu_lock, _ollama_sessions, _embedder_paused_for_session
    _gpu_lock = None
    _ollama_sessions = 0
    _embedder_paused_for_session = False
