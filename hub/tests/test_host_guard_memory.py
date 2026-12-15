"""Host guard: releasing embedder + Ollama VRAM/RAM on active/gaming and keeping pause extended across heartbeats."""

from __future__ import annotations

import httpx
import pytest

from app import host_guard
from app.config import get_settings
from app.db import session_scope
from tests.test_flow import env as env  # the fixture
from tests.test_flow import src_mp3 as src_mp3  # its file


@pytest.mark.asyncio
async def test_gaming_releases_ollama_and_embedder_then_idle_resumes(
    env, monkeypatch: pytest.MonkeyPatch, respx_mock
):
    monkeypatch.setenv("LLM_BASE_URL", "http://ollama:11434/v1")
    monkeypatch.setenv("LLM_MODEL", "gemma4-12b-uncensored:latest")
    monkeypatch.setenv("EMBEDDER_URL", "http://embedder:8090")
    monkeypatch.setenv("EMBEDDER_TOKEN", "embed-token")
    get_settings.cache_clear()

    respx_mock.get("http://ollama:11434/api/ps").mock(
        return_value=httpx.Response(200, json={"models": [{"name": "gemma4-12b-uncensored:latest"}]})
    )
    ollama_unload = respx_mock.post("http://ollama:11434/api/generate").mock(
        return_value=httpx.Response(200, json={"done": True})
    )
    embedder_unload = respx_mock.post(url__regex=r"http://embedder:8090/admin/unload\?.*").mock(
        return_value=httpx.Response(
            200,
            json={"vocal_loaded": True, "engine_loaded": False, "paused_s": 120.0, "anon": 5_600_000_000},
        )
    )
    embedder_resume = respx_mock.post("http://embedder:8090/admin/resume").mock(
        return_value=httpx.Response(200, json={"paused_s": 0.0})
    )

    async with session_scope() as s:
        unloaded = await host_guard.update(s, state="gaming", ttl_s=90, reason="game: aces")

    assert unloaded == ["gemma4-12b-uncensored:latest"]
    assert ollama_unload.called
    assert embedder_unload.called
    assert "pause_s=120" in str(embedder_unload.calls[0].request.url)
    assert host_guard.paused() is True

    async with session_scope() as s:
        await host_guard.update(s, state="idle", ttl_s=0, reason="pc idle")

    assert embedder_resume.called
    assert host_guard.paused() is False


@pytest.mark.asyncio
async def test_active_unload_ai_releases_both_and_heartbeats_extend_pause(
    env, monkeypatch: pytest.MonkeyPatch, respx_mock
):
    monkeypatch.setenv("LLM_BASE_URL", "http://ollama:11434/v1")
    monkeypatch.setenv("EMBEDDER_URL", "http://embedder:8090")
    get_settings.cache_clear()

    respx_mock.get("http://ollama:11434/api/ps").mock(
        return_value=httpx.Response(200, json={"models": [{"name": "gemma4-12b-uncensored:latest"}]})
    )
    ollama_unload = respx_mock.post("http://ollama:11434/api/generate").mock(
        return_value=httpx.Response(200, json={"done": True})
    )
    embedder_unload = respx_mock.post(url__regex=r"http://embedder:8090/admin/unload\?.*").mock(
        return_value=httpx.Response(200, json={"vocal_loaded": False, "engine_loaded": False, "paused_s": 120.0})
    )
    embedder_resume = respx_mock.post("http://embedder:8090/admin/resume").mock(
        return_value=httpx.Response(200, json={"paused_s": 0.0})
    )

    # First transition idle -> active with unload_ai=True unloads Ollama & embedder
    async with session_scope() as s:
        unloaded = await host_guard.update(s, state="active", ttl_s=120, reason="pc active", unload_ai=True)
    assert unloaded == ["gemma4-12b-uncensored:latest"]
    assert ollama_unload.call_count == 1
    assert embedder_unload.call_count == 1

    # Subsequent heartbeat in active (even with unload_ai=False) refreshes embedder's pause deadline
    async with session_scope() as s:
        await host_guard.update(s, state="active", ttl_s=120, reason="pc active", unload_ai=False)
    assert embedder_unload.call_count == 2
    assert ollama_unload.call_count == 1

    # Returning to idle resumes embedder
    async with session_scope() as s:
        await host_guard.update(s, state="idle", ttl_s=0, reason="pc idle")
    assert embedder_resume.call_count == 1


@pytest.mark.asyncio
async def test_active_without_unload_ai_does_not_release_the_embedder(
    env, monkeypatch: pytest.MonkeyPatch, respx_mock
):
    monkeypatch.setenv("LLM_BASE_URL", "http://ollama:11434/v1")
    monkeypatch.setenv("EMBEDDER_URL", "http://embedder:8090")
    get_settings.cache_clear()

    embedder_unload = respx_mock.post(url__regex=r"http://embedder:8090/admin/unload\?.*").mock(
        return_value=httpx.Response(200, json={"vocal_loaded": True})
    )

    async with session_scope() as s:
        await host_guard.update(s, state="active", ttl_s=90, reason="pc active (3s ago)", unload_ai=False)

    assert embedder_unload.called is False
    assert host_guard.paused() is True


@pytest.mark.asyncio
async def test_vocal_batch_sends_nothing_while_the_host_is_busy(env, monkeypatch: pytest.MonkeyPatch):
    from app import vocal

    monkeypatch.setattr(vocal.embedder, "configured", lambda: True)
    monkeypatch.setattr(host_guard, "paused", lambda: True)

    assert await vocal.process_batch(limit=1) == 0
