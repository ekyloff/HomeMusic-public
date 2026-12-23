"""Unit tests for dedicated lyrics LLM config, untranslated-line recovery, and GPU-aware background translation."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

from app.ai import llm as ai_llm
from app.config import Settings
from app.lyrics import bg_translate, translate


def test_lyrics_config_fallback_and_local_override():
    base = Settings(llm_base_url="https://openrouter.ai/api/v1", llm_api_key="sk-test", llm_model="claude-haiku")
    assert ai_llm.lyrics_config(base)[:3] == ("https://openrouter.ai/api/v1", "sk-test", "claude-haiku")
    assert ai_llm.lyrics_configured(base) is True

    local = Settings(
        llm_base_url="https://openrouter.ai/api/v1",
        llm_api_key="sk-test",
        llm_model="claude-haiku",
        lyrics_llm_base_url="http://ollama:11434/v1",
        lyrics_llm_model="gemma4:12b",
    )
    assert ai_llm.lyrics_config(local) == ("http://ollama:11434/v1", "", "gemma4:12b", 300.0)
    assert ai_llm.lyrics_configured(local) is True
    assert ai_llm.is_local(ai_llm.lyrics_config(local)[0]) is True


def test_needs_retranslate_catches_missed_english_lines_only():
    # Exact defect seen on The Weeknd — The Abyss
    assert translate._needs_retranslate(
        "Just promise me that it won't be slow",
        "Just promise me that it won't be slow",
        "ru",
    ) is True
    # Already translated into Cyrillic
    assert translate._needs_retranslate(
        "Just promise me that it won't be slow",
        "Просто пообещай, что это не затянется",
        "ru",
    ) is False
    # Pure vocalizations / interjections should NOT trigger retries
    assert translate._needs_retranslate("Ooh, yeah, oh, la la la", "Ooh, yeah, oh, la la la", "ru") is False
    # Short proper name / 2 words should NOT trigger false retries
    assert translate._needs_retranslate("Louis Vuitton", "Louis Vuitton", "ru") is False
    # Non-Cyrillic target doesn't run the Cyrillic check
    assert translate._needs_retranslate("Just promise me that it won't be slow", "Just promise me that it won't be slow", "en") is False
    # CJK lines without spaces must also be detected when echoed verbatim
    assert translate._needs_retranslate("溺れそうな夜も一人じゃないから", "溺れそうな夜も一人じゃないから", "ru") is True
    assert translate._needs_retranslate("溺れそうな夜も一人じゃないから", "Даже в ночь, когда тонешь, ты не один", "ru") is False


def test_strip_untranslated_blanks_echoed_foreign_lines_but_keeps_edits():
    src = ["溺れそうな夜も一人じゃないから", "Just be by your side", "Ooh, yeah"]
    dst = ["溺れそうな夜も一人じゃないから", "Just be by your side", "Ooh, yeah"]
    assert translate.strip_untranslated(src, dst, "ru") == ["", "", "Ooh, yeah"]
    assert translate.strip_untranslated(src, dst, "ru", edited=frozenset({1})) == ["", "Just be by your side", "Ooh, yeah"]


@pytest.mark.asyncio
async def test_llm_retries_missed_untranslated_line(monkeypatch):
    calls: list[str] = []

    class FakeCompletions:
        async def create(self, **kwargs):
            user_msg = kwargs["messages"][1]["content"]
            calls.append(user_msg)
            if len(calls) == 1:
                content = '{"lines": ["Я пытался быть сильным", "Just promise me that it won\'t be slow", "Но я снова падаю"]}'
            else:
                content = '{"lines": ["Просто пообещай, что это не будет мучительно долго"]}'
            return SimpleNamespace(choices=[SimpleNamespace(message=SimpleNamespace(content=content))])

    class FakeClient:
        def __init__(self, **_kwargs):
            self.base_url = "http://ollama:11434/v1"
            self.model = "gemma4:12b"
            self._client = SimpleNamespace(chat=SimpleNamespace(completions=FakeCompletions()))

        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return None

    monkeypatch.setattr(ai_llm, "lyrics_configured", lambda _s=None: True)
    monkeypatch.setattr(ai_llm, "lyrics_config", lambda _s=None: ("http://ollama:11434/v1", "", "gemma4:12b", 300.0))
    monkeypatch.setattr(ai_llm, "LLMClient", FakeClient)

    out = await translate.llm(
        ["I tried to be strong", "Just promise me that it won't be slow", "But I am falling again"],
        "ru",
        artist="The Weeknd",
        title="The Abyss",
    )
    assert len(calls) == 2
    assert out == [
        "Я пытался быть сильным",
        "Просто пообещай, что это не будет мучительно долго",
        "Но я снова падаю",
    ]


@pytest.mark.asyncio
async def test_gpu_guard_waits_for_embedder_and_yields_to_games(monkeypatch):
    monkeypatch.setattr(bg_translate, "_bg_loaded", True)
    with (
        patch.object(ai_llm, "ollama_has_model", AsyncMock(return_value=True)),
        patch.object(bg_translate, "_audio_intel_working", AsyncMock(return_value=False)),
        patch.object(ai_llm, "ollama_vram_mb", AsyncMock(return_value=8200)),
        patch.object(ai_llm, "unload_ollama", AsyncMock(return_value=True)) as unload,
        patch.object(bg_translate.embedder, "configured", return_value=True),
        patch.object(bg_translate.embedder, "EmbedderClient") as emb_cls,
    ):
        client = AsyncMock()
        # Case 1: embedder vocal models loaded -> wait and unload Ollama (only when loaded by bg worker)
        client.health = AsyncMock(return_value={"loaded": False, "vocal_loaded": True, "vocal_busy": False, "queue": {}})
        emb_cls.return_value.__aenter__.return_value = client
        state, _ = await bg_translate.check_gpu_ready("http://ollama:11434/v1", "gemma4:12b")
        assert state == "waiting_embedder"
        assert unload.await_count == 1
        assert bg_translate._bg_loaded is False

        # Case 1b: if bg worker did NOT load Ollama (user on-demand request), wait without evicting it
        unload.reset_mock()
        state, _ = await bg_translate.check_gpu_ready("http://ollama:11434/v1", "gemma4:12b")
        assert state == "waiting_embedder"
        assert unload.await_count == 0

        # Case 2: embedder idle, game running (other_mb = 12000 - 8200 = 3800 > 2500) -> unload & pause
        monkeypatch.setattr(bg_translate, "_bg_loaded", True)
        unload.reset_mock()
        client.health = AsyncMock(return_value={
            "loaded": False, "vocal_loaded": False, "vocal_busy": False, "queue": {"queued": 0, "running": 0},
            "gpu": {"used_mb": 12000, "free_mb": 4300, "util_pct": 12},
        })
        state, _ = await bg_translate.check_gpu_ready("http://ollama:11434/v1", "gemma4:12b")
        assert state == "paused_gpu"
        assert unload.await_count == 1

        # Case 3: GPU idle (only Ollama loaded: used=8800, ollama=8200 -> other=600) -> ready!
        monkeypatch.setattr(bg_translate, "_bg_loaded", True)
        unload.reset_mock()
        client.health = AsyncMock(return_value={
            "loaded": False, "vocal_loaded": False, "vocal_busy": False, "queue": {"queued": 0, "running": 0},
            "gpu": {"used_mb": 8800, "free_mb": 7500, "util_pct": 3},
        })
        state, note = await bg_translate.check_gpu_ready("http://ollama:11434/v1", "gemma4:12b")
        assert (state, note) == (None, None)
        assert unload.await_count == 0


@pytest.mark.asyncio
async def test_bg_translate_pick_next_compiles_with_aliased_exists(hub_env):
    """Regression: _pick_next must not raise SQLAlchemy auto-correlation InvalidRequestError."""
    from app.db import session_scope

    async with session_scope() as s:
        picked = await bg_translate._pick_next(s, "ru", "gemma4-12b-uncensored:latest")
    assert picked is None


def test_accel_path_supports_music_only_mode(tmp_path, monkeypatch):
    from app.api import listen as listen_api

    music_root = tmp_path / "music"
    data_dir = tmp_path / "data"
    music_root.mkdir()
    data_dir.mkdir()
    song = music_root / "FORTUNA 812" / "ParisLove.mp3"
    song.parent.mkdir()
    song.write_bytes(b"ok")
    cached = data_dir / "copy.mp3"
    cached.write_bytes(b"ok")

    monkeypatch.setattr(
        listen_api,
        "get_settings",
        lambda: SimpleNamespace(music_root=music_root, data_dir=data_dir),
    )

    local = SimpleNamespace(host="127.0.0.1")
    public = SimpleNamespace(host="203.0.113.10")
    assert (
        listen_api.accel_path(SimpleNamespace(headers={"x-homemusic-accel": "music"}, client=local), song)
        == "/_files/music/FORTUNA%20812/ParisLove.mp3"
    )
    assert listen_api.accel_path(SimpleNamespace(headers={"x-homemusic-accel": "music"}, client=local), cached) is None
    assert (
        listen_api.accel_path(SimpleNamespace(headers={"x-homemusic-accel": "1"}, client=local), cached)
        == "/_files/data/copy.mp3"
    )
    assert listen_api.accel_path(SimpleNamespace(headers={"x-homemusic-accel": "music"}, client=public), song) is None
    assert listen_api.accel_path(SimpleNamespace(headers={}, client=local), song) is None
