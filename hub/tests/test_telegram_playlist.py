"""Tests for Telegram playlist & album sharing, multi-group batching, per-user 5..100 track quota, and /open links."""

from __future__ import annotations

from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from app import config, links, quotas, telegram, telegram_chats, telegram_share
from app.api.telegram import TelegramSendAlbumIn, TelegramSendPlaylistIn
from app.models.accounts import User
from app.models.library import Track


def test_playlist_and_album_open_url(monkeypatch):
    monkeypatch.setenv("PUBLIC_DOMAIN", "music.example.com")
    monkeypatch.setenv("PUBLIC_HUB_URL", "")
    config.get_settings.cache_clear()
    try:
        assert links.playlist_open_url(42) == "https://music.example.com/open?pl=42"
        assert links.playlist_open_url(0) is None
        assert links.album_open_url(album_ref="lib:15") == "https://music.example.com/open?album=lib%3A15"
        assert links.album_open_url(nd_album_id="nd-99") == "https://music.example.com/open?nd_album=nd-99"
        assert links.album_open_url() is None
    finally:
        config.get_settings.cache_clear()


def test_collection_send_schemas_enforce_max_100_tracks():
    ok_pl = TelegramSendPlaylistIn(playlist_id="7", track_ids=list(range(1, 101)))
    assert len(ok_pl.track_ids) == 100
    with pytest.raises(ValidationError):
        TelegramSendPlaylistIn(playlist_id="7", track_ids=list(range(1, 102)))

    ok_al = TelegramSendAlbumIn(album_ref="lib:3", track_ids=list(range(1, 101)))
    assert len(ok_al.track_ids) == 100
    with pytest.raises(ValidationError):
        TelegramSendAlbumIn(album_ref="lib:3", track_ids=list(range(1, 102)))


def test_per_user_tg_share_quota_clamping():
    u_default = User(nd_username="u1", nd_password_enc="x", role="user", is_admin=False)
    assert quotas.limits_for(u_default).tg_share_tracks == 10

    u_custom = User(nd_username="u2", nd_password_enc="x", role="user", is_admin=False, quota_tg_share_tracks=45)
    assert quotas.limits_for(u_custom).tg_share_tracks == 45

    u_low = User(nd_username="u3", nd_password_enc="x", role="user", is_admin=False, quota_tg_share_tracks=2)
    assert quotas.limits_for(u_low).tg_share_tracks == 5

    u_high = User(nd_username="u4", nd_password_enc="x", role="moderator", is_admin=False, quota_tg_share_tracks=250)
    assert quotas.limits_for(u_high).tg_share_tracks == 100

    adm = User(nd_username="adm", nd_password_enc="x", role="admin", is_admin=True)
    assert quotas.limits_for(adm).tg_share_tracks == 100
    adm.quota_tg_share_tracks = 25
    assert quotas.limits_for(adm).tg_share_tracks == 25


def test_pack_media_group_batches_splits_by_10_and_45mb(tmp_path: Path):
    dummy_path = tmp_path / "t.mp3"
    dummy_track = Track(id=1, artist="A", title="T", fingerprint="a|t")

    def make_item(size_mb: float) -> telegram_share.PreparedTrackAudio:
        return telegram_share.PreparedTrackAudio(
            track=dummy_track,
            src=dummy_path,
            path=dummy_path,
            size=int(size_mb * 1024 * 1024),
            is_light=False,
        )

    # 23 small files -> 10 + 10 + 3
    small = [make_item(3.0) for _ in range(23)]
    packed_small = telegram_share.pack_media_group_batches(small)
    assert [len(b) for b in packed_small] == [10, 10, 3]

    # Byte ceiling (45 MB): three 20 MB files -> [20+20], [20]
    heavy = [make_item(20.0), make_item(20.0), make_item(20.0)]
    packed_heavy = telegram_share.pack_media_group_batches(heavy)
    assert [len(b) for b in packed_heavy] == [2, 1]

    # Single 47 MB file (> 45 MB media-group budget, <= 50 MB sendAudio limit) -> isolated 1-item batch
    solo = [make_item(10.0), make_item(47.0), make_item(10.0)]
    packed_solo = telegram_share.pack_media_group_batches(solo)
    assert [len(b) for b in packed_solo] == [1, 1, 1]


def test_playlist_button_data_hmac_format(monkeypatch):
    monkeypatch.setenv("HUB_SECRET_KEY", "test-secret-key")
    config.get_settings.cache_clear()
    try:
        pl = SimpleNamespace(id=19, created_at=datetime(2026, 12, 18, 10, 0, 0))
        like_cb = telegram_chats.playlist_button_data(pl, "like")
        queue_cb = telegram_chats.playlist_button_data(pl, "queue")
        assert telegram_chats._PLAYLIST_BUTTON.fullmatch(like_cb)
        assert telegram_chats._PLAYLIST_BUTTON.fullmatch(queue_cb)
        assert like_cb.startswith("pl_like:19:")
        assert queue_cb.startswith("pl_queue:19:")
        assert like_cb != queue_cb
    finally:
        config.get_settings.cache_clear()


async def test_send_playlist_and_album_modes(monkeypatch, tmp_path: Path):
    calls: list[tuple[str, dict]] = []
    sleeps: list[float] = []

    class FakeBot:
        async def get_chat(self, **kw):
            return SimpleNamespace(username="tester")

        async def send_photo(self, **kw):
            calls.append(("send_photo", kw))

        async def send_message(self, **kw):
            calls.append(("send_message", kw))

        async def send_audio(self, **kw):
            calls.append(("send_audio", kw))

        async def send_media_group(self, **kw):
            calls.append(("send_media_group", kw))

    @asynccontextmanager
    async def fake_bot_of(token: str, wait_s: float = 30):
        yield FakeBot()

    async def fake_sleep(delay: float) -> None:
        sleeps.append(delay)

    monkeypatch.setattr(telegram, "bot_of", fake_bot_of)
    monkeypatch.setattr(telegram.asyncio, "sleep", fake_sleep)

    f1 = tmp_path / "a.mp3"
    f2 = tmp_path / "b.mp3"
    f1.write_bytes(b"mp3-a")
    f2.write_bytes(b"mp3-b")

    # 0 tracks with cover -> 1 send_photo with inline buttons
    await telegram.send_playlist(
        "tok", "123", name="Night Drive", total_tracks=12, items=[],
        favorite_data="pl_like:1:abc", queue_data="pl_queue:1:def",
        cover=b"fake-jpg", playlist_url="https://music.example.com/open?pl=1", sender_id=123,
    )
    assert len(calls) == 1 and calls[-1][0] == "send_photo"
    assert "Night Drive" in calls[-1][1]["caption"]
    assert "12 треков" in calls[-1][1]["caption"]
    assert "От @tester" in calls[-1][1]["caption"]
    assert calls[-1][1]["reply_markup"] is not None

    # Album mode (no callback buttons, URL button only)
    calls.clear()
    await telegram.send_playlist(
        "tok", "123", name="Daft Punk — Discovery", total_tracks=14, batches=[],
        cover=None, playlist_url="https://music.example.com/open?album=42", sender_id=None,
    )
    assert len(calls) == 1 and calls[-1][0] == "send_message"
    assert "Daft Punk — Discovery" in calls[-1][1]["text"]
    assert calls[-1][1]["reply_markup"] is not None

    # 1 track -> 1 send_audio with inline buttons
    calls.clear()
    item1 = telegram.PlaylistAudioItem(path=f1, filename="a.mp3", title="Song A", performer="Artist A", duration_s=180)
    await telegram.send_playlist(
        "tok", "123", name="One Track", total_tracks=5, items=[item1],
        favorite_data="pl_like:1:abc", queue_data="pl_queue:1:def",
        playlist_url="https://music.example.com/open?pl=1", sender_id=123,
    )
    assert len(calls) == 1 and calls[-1][0] == "send_audio"
    assert calls[-1][1]["reply_markup"] is not None

    # 12 tracks -> 2 media groups (10 + 2) paced by 1.1s with Часть 1/2 and Часть 2/2
    calls.clear()
    sleeps.clear()
    item2 = telegram.PlaylistAudioItem(path=f2, filename="b.mp3", title="Song B", performer="Artist B", duration_s=200)
    twelve = [item1 if i % 2 == 0 else item2 for i in range(12)]
    await telegram.send_playlist(
        "tok", "123", name="Big Album", total_tracks=12, items=twelve,
        playlist_url="https://music.example.com/open?album=99", sender_id=123,
    )
    assert [c[0] for c in calls] == ["send_media_group", "send_media_group"]
    assert sleeps == [1.1]
    batch1_media = calls[0][1]["media"]
    batch2_media = calls[1][1]["media"]
    assert len(batch1_media) == 10 and "Часть 1/2" in (batch1_media[-1].caption or "")
    assert len(batch2_media) == 2 and "Часть 2/2" in (batch2_media[-1].caption or "")
