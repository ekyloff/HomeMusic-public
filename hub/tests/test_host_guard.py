"""Host PC activity guard: pausing Tidy/GPU background jobs, interrupting in-flight AI calls, unloading Ollama VRAM."""

from __future__ import annotations

import asyncio

import httpx
import pytest

from app import host_guard, moods, uncensor_audio
from app.config import get_settings
from app.db import session_scope
from app.jobs import queue
from app.lyrics import bg_translate
from app.models.system import Job
from app.tidy import ai
from tests.test_flow import env as env  # the fixture
from tests.test_flow import src_mp3 as src_mp3  # its file


@pytest.mark.asyncio
async def test_host_state_endpoint_auth_and_ollama_unload(env, monkeypatch: pytest.MonkeyPatch, respx_mock):
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=env["app"]), base_url="http://test") as client:
        # Unconfigured HOST_GUARD_TOKEN -> hidden (404)
        r = await client.get("/api/system/host-state")
        assert r.status_code == 404

        monkeypatch.setenv("HOST_GUARD_TOKEN", "secret-guard-token")
        monkeypatch.setenv("LLM_BASE_URL", "http://ollama:11434/v1")
        monkeypatch.setenv("LLM_MODEL", "gemma4-12b-uncensored:latest")
        get_settings.cache_clear()

        r = await client.post("/api/system/host-state", json={"state": "active"})
        assert r.status_code == 401

        respx_mock.get("http://ollama:11434/api/ps").mock(
            return_value=httpx.Response(200, json={"models": [{"name": "gemma4-12b-uncensored:latest"}]})
        )
        unload_route = respx_mock.post("http://ollama:11434/api/generate").mock(
            return_value=httpx.Response(200, json={"done": True})
        )

        headers = {"Authorization": "Bearer secret-guard-token"}
        r = await client.post(
            "/api/system/host-state",
            headers=headers,
            json={"state": "gaming", "unload_ai": True, "reason": "game: cs2", "ttl_s": 120},
        )
        assert r.status_code == 200
        body = r.json()
        assert body["paused"] is True
        assert body["state"] == "gaming"
        assert body["unloaded"] == ["gemma4-12b-uncensored:latest"]
        assert unload_route.called
        assert host_guard.paused() is True

        # Return to idle
        r = await client.post(
            "/api/system/host-state",
            headers=headers,
            json={"state": "idle", "reason": "pc idle"},
        )
        assert r.status_code == 200
        assert r.json()["paused"] is False
        assert host_guard.paused() is False


@pytest.mark.asyncio
async def test_queue_skips_tidy_jobs_while_paused_and_resumes_on_idle(env):
    async with session_scope() as s:
        tidy_job = await queue.enqueue(s, "tidy_scan", {}, priority=-5, max_attempts=1)
        normal_job = await queue.enqueue(s, "some_other_job", {}, priority=-10, max_attempts=1)
        await host_guard.update(s, state="active", ttl_s=60, reason="pc active")

    claimed_1 = await queue._claim("w1")
    assert claimed_1 is not None and claimed_1.id == normal_job.id
    assert await queue._claim("w1") is None

    async with session_scope() as s:
        stored_tidy = await s.get(Job, tidy_job.id)
        assert stored_tidy is not None and stored_tidy.status == "queued"
        assert stored_tidy.attempts == 0
        await host_guard.update(s, state="idle", ttl_s=0, reason="pc idle")

    claimed_2 = await queue._claim("w1")
    assert claimed_2 is not None and claimed_2.id == tidy_job.id


@pytest.mark.asyncio
async def test_running_tidy_job_defers_without_burning_attempts(env):
    called = 0

    @queue.handler("tidy_test_defer")
    async def _run(_job: Job) -> None:
        nonlocal called
        called += 1
        host_guard.check()

    try:
        async with session_scope() as s:
            job = await queue.enqueue(s, "tidy_test_defer", {}, priority=-5, max_attempts=1)

        claimed = await queue._claim("w1")
        assert claimed is not None and claimed.id == job.id

        async with session_scope() as s:
            await host_guard.update(s, state="gaming", ttl_s=60, reason="game: eldenring")

        await queue.run_job(claimed)
        assert called == 1

        async with session_scope() as s:
            stored = await s.get(Job, job.id)
            assert stored is not None
            assert stored.status == "queued"
            assert stored.attempts == 0
    finally:
        queue._handlers.pop("tidy_test_defer", None)


@pytest.mark.asyncio
async def test_run_interruptible_cancels_inflight_llm_and_unloads(env, monkeypatch: pytest.MonkeyPatch, respx_mock):
    monkeypatch.setenv("LLM_BASE_URL", "http://ollama:11434/v1")
    monkeypatch.setenv("LLM_MODEL", "gemma4-12b-uncensored:latest")
    get_settings.cache_clear()

    respx_mock.get("http://ollama:11434/api/ps").mock(
        return_value=httpx.Response(200, json={"models": [{"name": "gemma4-12b-uncensored:latest"}]})
    )
    unload_route = respx_mock.post("http://ollama:11434/api/generate").mock(
        return_value=httpx.Response(200, json={"done": True})
    )

    started = asyncio.Event()
    cancelled = asyncio.Event()

    async def fake_slow_llm():
        started.set()
        try:
            await asyncio.sleep(30)
        except asyncio.CancelledError:
            cancelled.set()
            raise

    task = asyncio.create_task(host_guard.run_interruptible(fake_slow_llm()))
    await started.wait()

    async with session_scope() as s:
        await host_guard.update(s, state="gaming", ttl_s=60, reason="game: cs2", unload_ai=True)

    with pytest.raises(host_guard.HostPaused):
        await task

    assert cancelled.is_set()
    assert unload_route.called

    # ai.ask also aborts cleanly when paused without marking questions asked
    async with session_scope() as s:
        budget = ai.Budget(0.0, 2.0)
        with pytest.raises(host_guard.HostPaused):
            await ai.ask(s, budget, "cyrillic", [{"id": 1, "title": "Song", "artist": "Art"}])


@pytest.mark.asyncio
async def test_background_gpu_loops_skip_while_host_paused(env, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(host_guard, "paused", lambda: True)
    monkeypatch.setattr(moods.embedder, "configured", lambda: True)
    monkeypatch.setattr(uncensor_audio.embedder, "configured", lambda: True)

    assert await moods.infer_batch(limit=1) == 0
    assert await uncensor_audio.process_batch(limit=1) == 0

    state, note = await bg_translate.check_gpu_ready("http://ollama:11434/v1", "gemma4-12b-uncensored:latest")
    assert state == "paused_gpu"
    assert note is not None


@pytest.mark.asyncio
async def test_mix_naming_skips_llm_while_host_paused(env, monkeypatch: pytest.MonkeyPatch):
    from datetime import datetime

    from app.mixes import naming

    monkeypatch.setattr(host_guard, "paused", lambda: True)
    monkeypatch.setattr(naming.llm, "configured", lambda: True)

    def _boom(*_args, **_kwargs):
        raise AssertionError("LLMClient must not be called while host PC is busy/gaming")

    monkeypatch.setattr(naming.llm, "LLMClient", _boom)

    title, desc = await naming.name_mix(1, [], datetime(2026, 12, 14, 18, 43), {})
    assert title.startswith("Микс дня")
    assert desc == ""


@pytest.mark.asyncio
async def test_host_state_reports_ollama_cpu_fallback(env, monkeypatch: pytest.MonkeyPatch, respx_mock):
    monkeypatch.setenv("HOST_GUARD_TOKEN", "secret-guard-token")
    monkeypatch.setenv("LLM_BASE_URL", "http://ollama:11434/v1")
    monkeypatch.setenv("LLM_MODEL", "gemma4-12b-uncensored:latest")
    get_settings.cache_clear()
    headers = {"Authorization": "Bearer secret-guard-token"}

    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=env["app"]), base_url="http://test") as client:
        # Healthy GPU load (95%+ VRAM) -> ollama_cpu_models is empty
        respx_mock.get("http://ollama:11434/api/ps").mock(
            return_value=httpx.Response(200, json={
                "models": [{"name": "gemma4-12b-uncensored:latest", "size": 8_100_000_000, "size_vram": 7_800_000_000}]
            })
        )
        r = await client.get("/api/system/host-state", headers=headers)
        assert r.status_code == 200
        assert r.json()["ollama_loaded"] == ["gemma4-12b-uncensored:latest"]
        assert r.json()["ollama_cpu_models"] == []

        # CUDA bridge dropped -> 100% CPU fallback (size_vram == 0)
        respx_mock.get("http://ollama:11434/api/ps").mock(
            return_value=httpx.Response(200, json={
                "models": [{"name": "gemma4-12b-uncensored:latest", "size": 8_100_000_000, "size_vram": 0}]
            })
        )
        r = await client.get("/api/system/host-state", headers=headers)
        assert r.status_code == 200
        assert r.json()["ollama_loaded"] == ["gemma4-12b-uncensored:latest"]
        assert r.json()["ollama_cpu_models"] == ["gemma4-12b-uncensored:latest"]

        # Partial spill (>50% in RAM) -> also flagged
        respx_mock.get("http://ollama:11434/api/ps").mock(
            return_value=httpx.Response(200, json={
                "models": [{"name": "gemma4-12b-uncensored:latest", "size": 8_100_000_000, "size_vram": 2_000_000_000}]
            })
        )
        loaded, cpu_models = await host_guard.loaded_models_info()
        assert loaded == ["gemma4-12b-uncensored:latest"]
        assert cpu_models == ["gemma4-12b-uncensored:latest"]
