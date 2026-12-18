"""Host PC activity guard: pauses background GPU/AI work and unloads Ollama + embedder while the PC is in use or
a game is running (`scripts/pc-guard.ps1`).

State lives in memory in both processes (synchronized via `app.relay`) with a short lease TTL so a crashed
watcher never leaves background jobs paused permanently, and in `AppSetting` (`host_guard`) so a worker restart
inherits the active lease immediately.
"""

from __future__ import annotations

import asyncio
import hmac
import logging
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Literal

import httpx
from sqlalchemy.ext.asyncio import AsyncSession

from app import relay
from app.ai.gpu_arbiter import local_ollama_urls
from app.config import get_settings
from app.models.system import AppSetting

log = logging.getLogger(__name__)

SETTING_KEY = "host_guard"
HostMode = Literal["idle", "active", "gaming"]

_mode: HostMode = "idle"
_until_mono: float = 0.0
_reason: str = ""
_pause_waiters: set[asyncio.Event] = set()
_resume_callbacks: list[Callable[[], None]] = []
# True once embedder was told to pause/unload: heartbeats keep refreshing its TTL until the PC goes idle again.
_embedder_paused: bool = False


@dataclass(frozen=True)
class HostSnapshot:
    paused: bool
    state: HostMode
    reason: str
    remaining_s: float


class HostPaused(Exception):
    """Raised inside background work when the host PC becomes active or starts a game."""


def paused() -> bool:
    """Whether host PC activity currently pauses background AI/Tidy work."""
    if _mode == "idle":
        return False
    return time.monotonic() < _until_mono


def snapshot() -> HostSnapshot:
    """Current host guard state for diagnostics and `-Status` reporting."""
    remaining = max(0.0, _until_mono - time.monotonic()) if _mode != "idle" else 0.0
    is_paused = _mode != "idle" and remaining > 0
    return HostSnapshot(
        paused=is_paused,
        state=_mode if is_paused else "idle",
        reason=_reason if is_paused else "",
        remaining_s=round(remaining, 1),
    )


def check() -> None:
    """Raise `HostPaused` immediately if the host PC is currently active or gaming."""
    if paused():
        raise HostPaused(_reason or f"ПК занят ({_mode}) — задача ждёт простоя")


def on_resume(callback: Callable[[], None]) -> None:
    """Register a callback invoked when host state returns to `idle`."""
    if callback not in _resume_callbacks:
        _resume_callbacks.append(callback)


def _notify_pause() -> None:
    for ev in list(_pause_waiters):
        ev.set()


def _notify_resume() -> None:
    for cb in list(_resume_callbacks):
        cb()


def _apply_local(state: HostMode, ttl_s: float, reason: str) -> bool:
    """Update in-memory lease; returns True if the host is now paused."""
    global _mode, _until_mono, _reason
    was_paused = paused()
    if state == "idle" or ttl_s <= 0:
        _mode = "idle"
        _until_mono = 0.0
        _reason = reason
        if was_paused:
            log.info("host-guard: PC idle%s — resuming background AI/Tidy", f" ({reason})" if reason else "")
            _notify_resume()
        return False
    _mode = state
    _until_mono = time.monotonic() + ttl_s
    _reason = reason
    if not was_paused:
        log.info("host-guard: PC %s%s — pausing background AI/Tidy for %.0fs", state, f" ({reason})" if reason else "", ttl_s)
    _notify_pause()
    return True


@relay.on("host_guard")
def _on_relay(msg: dict[str, object]) -> None:
    raw_state = str(msg.get("state") or "idle")
    state: HostMode = raw_state if raw_state in ("active", "gaming") else "idle"
    raw_ttl = msg.get("ttl_s", 0.0)
    ttl_s = float(raw_ttl) if isinstance(raw_ttl, (int, float)) else 0.0
    reason = str(msg.get("reason") or "")
    _apply_local(state, ttl_s, reason)


async def load(s: AsyncSession) -> None:
    """Restore non-expired lease from DB on worker startup."""
    row = await s.get(AppSetting, SETTING_KEY)
    if row is None or not isinstance(row.value_json, dict):
        return
    raw_state = str(row.value_json.get("state") or "idle")
    state: HostMode = raw_state if raw_state in ("active", "gaming") else "idle"
    raw_until = row.value_json.get("until_ts", 0.0)
    until_ts = float(raw_until) if isinstance(raw_until, (int, float)) else 0.0
    reason = str(row.value_json.get("reason") or "")
    ttl_s = until_ts - time.time()
    if state != "idle" and ttl_s > 0:
        _apply_local(state, ttl_s, reason)
    else:
        _apply_local("idle", 0.0, "")


async def loaded_models_info() -> tuple[list[str], list[str]]:
    """Return `(loaded_names, cpu_offloaded_names)` from local Ollama `/api/ps`.

    A model is flagged as CPU-offloaded when `size > 0` and `size_vram < size * 0.5`
    (e.g. when the WSL2 CUDA bridge drops and Ollama silently falls back to CPU/RAM).
    """
    roots = local_ollama_urls()
    if not roots:
        return [], []
    names: list[str] = []
    cpu_names: list[str] = []
    async with httpx.AsyncClient(timeout=httpx.Timeout(3.0, connect=1.5)) as client:
        for root in roots:
            try:
                resp = await client.get(f"{root}/api/ps")
                resp.raise_for_status()
                data = resp.json()
            except (httpx.HTTPError, ValueError) as e:
                log.debug("host-guard: ollama /api/ps check failed (%s): %r", root, e)
                continue
            models = data.get("models") if isinstance(data, dict) else None
            if not isinstance(models, list):
                continue
            for item in models:
                if not isinstance(item, dict):
                    continue
                name = item.get("name") or item.get("model")
                if not isinstance(name, str) or not name:
                    continue
                if name not in names:
                    names.append(name)
                size = item.get("size")
                size_vram = item.get("size_vram")
                if (
                    isinstance(size, int | float)
                    and size > 0
                    and isinstance(size_vram, int | float)
                    and size_vram < size * 0.5
                    and name not in cpu_names
                ):
                    cpu_names.append(name)
    return names, cpu_names


async def loaded_models() -> list[str]:
    """List local Ollama models currently loaded across all configured local Ollama URLs."""
    names, _ = await loaded_models_info()
    return names


async def unload_ollama(reason: str = "") -> list[str]:
    """Unload any locally loaded Ollama models from VRAM (`keep_alive: 0`)."""
    roots = local_ollama_urls()
    if not roots:
        return []
    unloaded: list[str] = []
    async with httpx.AsyncClient(timeout=httpx.Timeout(10.0, connect=2.0)) as client:
        for root in roots:
            try:
                ps_resp = await client.get(f"{root}/api/ps")
                ps_resp.raise_for_status()
                data = ps_resp.json()
            except (httpx.HTTPError, ValueError) as e:
                log.debug("host-guard: ollama /api/ps check failed (%s): %r", root, e)
                continue
            models = data.get("models") if isinstance(data, dict) else None
            if not isinstance(models, list):
                continue
            for item in models:
                if not isinstance(item, dict):
                    continue
                name = item.get("name") or item.get("model")
                if not isinstance(name, str) or not name:
                    continue
                try:
                    resp = await client.post(
                        f"{root}/api/generate",
                        json={"model": name, "prompt": "", "keep_alive": 0},
                    )
                    resp.raise_for_status()
                    if name not in unloaded:
                        unloaded.append(name)
                    log.info("host-guard: unloaded Ollama model %s%s", name, f" ({reason})" if reason else "")
                except httpx.HTTPError as e:
                    log.warning("host-guard: failed to unload Ollama model %s (%s): %r", name, reason or "busy", e)
    return unloaded


async def unload_embedder(reason: str = "", pause_s: float = 120.0) -> dict[str, object]:
    """Free the embedder's VRAM/RAM now and keep it paused for `pause_s` seconds."""
    global _embedder_paused

    from app.mixes import embedder as embedder_client  # local: keeps this module importable without app.mixes

    if not embedder_client.configured():
        return {}
    try:
        async with embedder_client.EmbedderClient() as client:
            stats = await client.admin_unload(pause_s)
    except Exception as e:  # the guard must never break the caller's request over a release
        log.info("host-guard: embedder release skipped (%s): %r", reason or "busy", e)
        return {}
    if not isinstance(stats, dict):
        return {}
    _embedder_paused = True
    busy = bool(stats.get("vocal_loaded") or stats.get("engine_loaded") or stats.get("vocal_busy"))
    line = "host-guard: embedder paused for %.0fs%s (vocal=%s, model=%s, anon=%.0f MB, cache=%.0f MB)"
    args = (
        pause_s,
        f" ({reason})" if reason else "",
        stats.get("vocal_loaded"),
        stats.get("engine_loaded"),
        (stats.get("anon") or 0) / 2**20,
        (stats.get("file") or 0) / 2**20,
    )
    if busy:
        log.info(line, *args)
    else:
        log.debug(line, *args)
    return stats


async def resume_embedder() -> None:
    """The PC is idle again: let the embedder load models on the next job without waiting out its pause."""
    global _embedder_paused

    from app.mixes import embedder as embedder_client

    if not embedder_client.configured():
        _embedder_paused = False
        return
    try:
        async with embedder_client.EmbedderClient() as client:
            await client.admin_resume()
    except Exception as e:  # an unreachable embedder keeps its own pause until it expires
        log.debug("host-guard: embedder resume skipped: %r", e)
        return
    _embedder_paused = False
    log.info("host-guard: embedder resumed (PC idle)")


async def update(
    s: AsyncSession,
    *,
    state: HostMode,
    ttl_s: float,
    reason: str = "",
    unload_ai: bool = False,
) -> list[str]:
    """Persist and broadcast updated host state; release AI models when the PC is active (`unload_ai`) or gaming."""
    was_paused = paused()
    effective_ttl = float(ttl_s) if state != "idle" else 0.0
    _apply_local(state, effective_ttl, reason)
    value = {
        "state": state,
        "until_ts": (time.time() + effective_ttl) if effective_ttl > 0 else 0.0,
        "reason": reason,
    }
    row = await s.get(AppSetting, SETTING_KEY)
    if row is None:
        s.add(AppSetting(key=SETTING_KEY, value_json=value))
    else:
        row.value_json = value
    await s.flush()
    relay.send("host_guard", state=state, ttl_s=effective_ttl, reason=reason)
    if state == "idle":
        # Owner stepped away: clear embedder's pause so queued work resumes immediately (also after Hub restart).
        if _embedder_paused or was_paused:
            await resume_embedder()
        return []
    pause_s = max(float(ttl_s), 120.0)
    if unload_ai or state == "gaming":
        ollama, _embedder = await asyncio.gather(
            unload_ollama(reason or state),
            unload_embedder(reason or state, pause_s=pause_s),
            return_exceptions=True,
        )
        return ollama if isinstance(ollama, list) else []
    if _embedder_paused:
        # Heartbeat in `active`: extend embedder's pause TTL so it never expires mid-session.
        await unload_embedder(reason or state, pause_s=pause_s)
    return []


async def run_interruptible[T](awaitable: Awaitable[T]) -> T:
    """Run `awaitable`, cancelling it immediately if host PC becomes active/gaming."""
    if paused():
        if asyncio.iscoroutine(awaitable):
            awaitable.close()
        check()
    pause_ev = asyncio.Event()
    _pause_waiters.add(pause_ev)
    work = asyncio.ensure_future(awaitable)
    waiter = asyncio.create_task(pause_ev.wait())
    try:
        done, _ = await asyncio.wait((work, waiter), return_when=asyncio.FIRST_COMPLETED)
        if work in done:
            return work.result()
        work.cancel()
        try:
            await work
        except asyncio.CancelledError:
            if not pause_ev.is_set():
                raise
        raise HostPaused(_reason or f"ПК занят ({_mode}) — задача приостановлена")
    finally:
        _pause_waiters.discard(pause_ev)
        if not waiter.done():
            waiter.cancel()
            await asyncio.gather(waiter, return_exceptions=True)


def token_valid(authorization: str | None) -> bool | None:
    """Validate Bearer token for host-guard endpoints; None when `HOST_GUARD_TOKEN` is disabled."""
    token = get_settings().host_guard_token.strip()
    if not token:
        return None
    said = authorization or ""
    return hmac.compare_digest(said.encode(), f"Bearer {token}".encode())


def reset_for_tests() -> None:
    """Clear in-memory host guard state between tests."""
    global _mode, _until_mono, _reason, _embedder_paused
    _mode = "idle"
    _until_mono = 0.0
    _reason = ""
    _embedder_paused = False
    _pause_waiters.clear()
