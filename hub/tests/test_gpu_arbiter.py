"""GPU arbiter: mutually exclusive VRAM handover between local Ollama and `embedder`."""

from __future__ import annotations

import asyncio

import httpx
import pytest

from app import host_guard
from app.ai import gpu_arbiter
from app.config import get_settings


@pytest.mark.asyncio
async def test_for_ollama_unloads_busy_embedder_and_resumes_when_idle(monkeypatch: pytest.MonkeyPatch, respx_mock):
    gpu_arbiter.reset_for_tests()
    host_guard.reset_for_tests()
    monkeypatch.setenv("EMBEDDER_URL", "http://embedder:8090")
    get_settings.cache_clear()

    respx_mock.get("http://embedder:8090/healthz").mock(
        return_value=httpx.Response(
            200,
            json={"loaded": False, "vocal_loaded": True, "vocal_busy": False, "queue": {"queued": 0, "running": 0}},
        )
    )
    unload_route = respx_mock.post(url__regex=r"http://embedder:8090/admin/unload\?.*").mock(
        return_value=httpx.Response(200, json={"released": True, "paused_s": 300.0})
    )
    resume_route = respx_mock.post("http://embedder:8090/admin/resume").mock(
        return_value=httpx.Response(200, json={"paused_s": 0.0})
    )

    async with gpu_arbiter.for_ollama("http://ollama:11434/v1", "gemma4-12b-uncensored:latest"):
        assert unload_route.call_count == 1
        assert "wait=90" in str(unload_route.calls[0].request.url)
        assert resume_route.call_count == 0

    assert resume_route.call_count == 1


@pytest.mark.asyncio
async def test_for_ollama_does_not_resume_embedder_if_host_paused(monkeypatch: pytest.MonkeyPatch, respx_mock):
    gpu_arbiter.reset_for_tests()
    host_guard.reset_for_tests()
    monkeypatch.setenv("EMBEDDER_URL", "http://embedder:8090")
    get_settings.cache_clear()

    respx_mock.get("http://embedder:8090/healthz").mock(
        return_value=httpx.Response(
            200,
            json={"loaded": True, "vocal_loaded": False, "vocal_busy": False, "queue": {}},
        )
    )
    respx_mock.post(url__regex=r"http://embedder:8090/admin/unload\?.*").mock(
        return_value=httpx.Response(200, json={"released": True})
    )
    resume_route = respx_mock.post("http://embedder:8090/admin/resume").mock(
        return_value=httpx.Response(200, json={"paused_s": 0.0})
    )

    async with gpu_arbiter.for_ollama("http://ollama:11434/v1", "gemma4-12b-uncensored:latest"):
        # Host becomes active mid-call -> embedder must remain paused on exit
        monkeypatch.setattr(host_guard, "paused", lambda: True)

    assert resume_route.call_count == 0


@pytest.mark.asyncio
async def test_for_embedder_evicts_loaded_ollama_and_waits_for_vram_zero(monkeypatch: pytest.MonkeyPatch, respx_mock):
    gpu_arbiter.reset_for_tests()
    host_guard.reset_for_tests()
    monkeypatch.setenv("LLM_BASE_URL", "http://ollama:11434/v1")
    monkeypatch.setenv("LYRICS_LLM_BASE_URL", "http://ollama:11434/v1")
    get_settings.cache_clear()

    ps_calls = 0

    def ps_side_effect(_request):
        nonlocal ps_calls
        ps_calls += 1
        if ps_calls == 1:
            return httpx.Response(
                200, json={"models": [{"name": "gemma4-12b-uncensored:latest", "size_vram": 8_000_000_000}]}
            )
        return httpx.Response(200, json={"models": []})

    respx_mock.get("http://ollama:11434/api/ps").mock(side_effect=ps_side_effect)
    evict_route = respx_mock.post("http://ollama:11434/api/generate").mock(
        return_value=httpx.Response(200, json={"done": True})
    )

    async with gpu_arbiter.for_embedder("vocal"):
        assert evict_route.call_count == 1
        assert ps_calls >= 2


@pytest.mark.asyncio
async def test_gpu_arbiter_serializes_ollama_and_embedder(monkeypatch: pytest.MonkeyPatch):
    gpu_arbiter.reset_for_tests()
    monkeypatch.setenv("EMBEDDER_URL", "")
    monkeypatch.setenv("LLM_BASE_URL", "https://openrouter.ai/api/v1")
    monkeypatch.setenv("LYRICS_LLM_BASE_URL", "")
    get_settings.cache_clear()

    order: list[str] = []
    entered_first = asyncio.Event()

    async def ollama_job():
        async with gpu_arbiter.for_ollama("http://ollama:11434/v1", "gemma4"):
            order.append("ollama_start")
            entered_first.set()
            await asyncio.sleep(0.05)
            order.append("ollama_end")

    async def embedder_job():
        await entered_first.wait()
        async with gpu_arbiter.for_embedder("vocal"):
            order.append("embedder_start")
            order.append("embedder_end")

    await asyncio.gather(ollama_job(), embedder_job())
    assert order == ["ollama_start", "ollama_end", "embedder_start", "embedder_end"]


@pytest.mark.asyncio
async def test_prefer_ollama_holds_embedder_across_multiple_batches(monkeypatch: pytest.MonkeyPatch, respx_mock):
    gpu_arbiter.reset_for_tests()
    host_guard.reset_for_tests()
    monkeypatch.setenv("EMBEDDER_URL", "http://embedder:8090")
    get_settings.cache_clear()

    respx_mock.get("http://embedder:8090/healthz").mock(
        return_value=httpx.Response(
            200,
            json={"loaded": False, "vocal_loaded": True, "vocal_busy": False, "queue": {}},
        )
    )
    unload_route = respx_mock.post(url__regex=r"http://embedder:8090/admin/unload\?.*").mock(
        return_value=httpx.Response(200, json={"released": True, "paused_s": 300.0})
    )
    resume_route = respx_mock.post("http://embedder:8090/admin/resume").mock(
        return_value=httpx.Response(200, json={"paused_s": 0.0})
    )
    woke = 0

    def _wake():
        nonlocal woke
        woke += 1

    gpu_arbiter.on_ollama_done(_wake)

    async with gpu_arbiter.prefer_ollama():
        assert gpu_arbiter.ollama_preferred() is True
        async with gpu_arbiter.for_ollama("http://ollama:11434/v1", "gemma4"):
            pass
        assert resume_route.call_count == 0  # still held for the pass
        async with gpu_arbiter.for_ollama("http://ollama:11434/v1", "gemma4"):
            pass
        assert resume_route.call_count == 0

    assert gpu_arbiter.ollama_preferred() is False
    assert unload_route.call_count == 2
    assert resume_route.call_count == 1
    assert woke >= 1


@pytest.mark.asyncio
async def test_tidy_ai_flush_respects_host_guard_and_prefers_ollama(hub_env, monkeypatch: pytest.MonkeyPatch):
    from app import db
    from app.models.tidy import TidyAiQueue
    from app.tidy import ai, ai_flush

    gpu_arbiter.reset_for_tests()
    host_guard.reset_for_tests()
    monkeypatch.setattr(ai, "available", lambda: True)

    seen_preferred: list[bool] = []

    async def _fake_flush_task(s, budget, task, *, force=False, max_batch=ai.BATCH):
        seen_preferred.append(gpu_arbiter.ollama_preferred())
        return 0, set()

    monkeypatch.setattr(ai_flush, "flush_task", _fake_flush_task)

    db.init_engine()
    try:
        async with db.session_scope() as s:
            s.add(
                TidyAiQueue(
                    asked_key="k-1",
                    task="version",
                    subject_type="track",
                    subject_id=1,
                    question_json={"title": "A", "other": "A (Live)"},
                )
            )
            await s.flush()

        # While PC is busy/gaming, ai_flush does not start Ollama at all.
        monkeypatch.setattr(host_guard, "paused", lambda: True)
        assert await ai_flush.flush_all(force=True) == 0
        assert seen_preferred == []

        # When idle and force=True (or batch ready), ai_flush holds gpu_arbiter.prefer_ollama().
        monkeypatch.setattr(host_guard, "paused", lambda: False)
        assert await ai_flush.flush_all(force=True) == 0
        assert seen_preferred == [True]
        assert gpu_arbiter.ollama_preferred() is False
    finally:
        await db.dispose()
