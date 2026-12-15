"""The host guard's hooks inside the embedder: the pause flag, admin unload/resume, heap trim and cgroup numbers."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.memory import cgroup_stats, reclaim_memory, trim_heap
from app.models import GpuBusy
from app.vocal import VocalEngine


def test_pause_blocks_loading_until_resumed(settings):
    engine = VocalEngine(settings)

    engine.pause(0)
    assert engine.paused() is False  # a zero pause is no pause at all

    engine.pause(60)
    assert engine.paused() is True
    with pytest.raises(GpuBusy, match="paused by host"):
        engine._ensure_loaded()

    # A zero-pause call (e.g. one-shot unload from GPU arbiter) must NOT clear an existing host pause.
    engine.pause(0)
    assert engine.paused() is True

    engine.resume()
    assert engine.paused() is False
    assert engine.paused_s == 0.0


def test_admin_unload_and_resume_endpoints(settings):
    app = create_app(settings)
    with TestClient(app) as client:
        # One-shot unload with pause_s=0 does not set paused_s
        r = client.post("/admin/unload", params={"pause_s": 0, "wait": 2})
        assert r.status_code == 200
        body = r.json()
        assert body["paused_s"] == 0.0
        assert body["released"] is True

        # Host-guard pause sets paused_s and reflects in /healthz and /admin/memory
        r = client.post("/admin/unload", params={"pause_s": 120, "wait": 0})
        assert r.status_code == 200
        assert r.json()["paused_s"] > 100.0

        hz = client.get("/healthz").json()
        assert hz["paused_s"] > 100.0

        mem = client.get("/admin/memory").json()
        assert mem["vocal_paused_s"] > 100.0
        assert mem["engine_paused_s"] > 100.0

        # Resume clears the pause immediately
        r = client.post("/admin/resume")
        assert r.status_code == 200
        assert r.json()["paused_s"] == 0.0
        assert client.get("/healthz").json()["paused_s"] == 0.0


def test_cgroup_stats_have_the_keys_the_host_guard_reads():
    stats = cgroup_stats()
    assert set(stats) == {"current", "max", "anon", "file", "inactive_file"}
    assert all(value is None or isinstance(value, int) for value in stats.values())


def test_trim_heap_and_reclaim_never_raise_outside_a_cgroup():
    # the test host has no /sys/fs/cgroup/memory.reclaim of its own: both helpers report "nothing done", not an error
    assert isinstance(trim_heap(), bool)
    freed = reclaim_memory("1")
    assert freed is None or freed >= 0


def test_vocal_engine_periodic_trim_runs_every_n_tracks(settings, monkeypatch):
    from app import vocal

    calls = 0

    def _fake_trim() -> bool:
        nonlocal calls
        calls += 1
        return True

    monkeypatch.setattr(vocal, "trim_heap", _fake_trim)
    engine = VocalEngine(settings)

    for _ in range(vocal.PERIODIC_TRIM_EVERY - 1):
        assert engine._maybe_periodic_trim() is False
    assert calls == 0

    assert engine._maybe_periodic_trim() is True
    assert calls == 1
    assert engine._maybe_periodic_trim() is False
