"""Playlist Mix mode (`PUT /api/playlists/{id}/mix`, `PUT /api/playlists/{id}/transitions/{track_id}`,
`GET /api/playlists/peaks/{track_id}`, `FileOut.bpm/musical_key`, and onboarding artist placeholder filter)."""

from __future__ import annotations

from pathlib import Path

from app.db import session_scope
from app.library import artist_cards, upgrade
from app.main import create_app
from app.models.library import Track, TrackFile
from tests.support import app_client, offline_respx
from tests.test_mixes import ND as FakeND


def test_placeholder_artist_filter() -> None:
    assert artist_cards.is_real_artist_name("Три дня дождя") is True
    assert artist_cards.is_real_artist_name("НЕБОТОШНИТ") is True
    assert artist_cards.is_real_artist_name("и ещё 1 исполнитель") is False
    assert artist_cards.is_real_artist_name("еще 2 исполнителя") is False
    assert artist_cards.is_real_artist_name("Various Artists") is False
    assert artist_cards.is_real_artist_name("   ") is False


async def test_playlist_mix_toggle_transitions_bpm_cards_and_peaks(hub_env: Path, monkeypatch) -> None:
    nd = FakeND()
    nd.songs["s1"] = {"id": "s1", "title": "Intro", "artist": "Artist A", "duration": 180}
    nd.songs["s2"] = {"id": "s2", "title": "Drop", "artist": "Artist B", "duration": 200}

    lib_dir = hub_env / "library"
    lib_dir.mkdir(parents=True, exist_ok=True)
    audio_file = lib_dir / "t1.mp3"
    audio_file.write_bytes(b"ID3-fake-audio")

    async def fake_peaks(_path: Path, n: int = 160) -> list[int]:
        return [50] * n

    monkeypatch.setattr(upgrade, "peaks", fake_peaks)

    with offline_respx() as router:
        router.route(host="navidrome.test").mock(side_effect=nd.handler)
        app = create_app()
        async with app.router.lifespan_context(app), app_client(app) as c:
            async with session_scope() as s:
                t1 = Track(
                    artist="Artist A",
                    title="Intro",
                    fingerprint="artist a intro",
                    duration_s=180,
                    files=[
                        TrackFile(
                            uid="u-mix-1",
                            path="t1.mp3",
                            nd_song_id="s1",
                            codec="mp3",
                            bitrate_kbps=320,
                            bpm=124,
                            musical_key="Am",
                            main=True,
                        )
                    ],
                )
                t2 = Track(
                    artist="Artist B",
                    title="Drop",
                    fingerprint="artist b drop",
                    duration_s=200,
                    files=[
                        TrackFile(
                            uid="u-mix-2",
                            path="t2.mp3",
                            nd_song_id="s2",
                            codec="mp3",
                            bitrate_kbps=320,
                            bpm=126,
                            musical_key="Em",
                            main=True,
                        )
                    ],
                )
                s.add_all([t1, t2])
                await s.flush()
                tid1, tid2 = t1.id, t2.id

            created = await c.post("/api/playlists", json={"name": "Club Mix"})
            assert created.status_code == 200, created.text
            pid = created.json()["id"]
            assert created.json()["mix_enabled"] is False

            added = await c.post(f"/api/playlists/{pid}/add", json={"track_ids": [tid1, tid2]})
            assert added.status_code == 200, added.text

            toggled = await c.put(f"/api/playlists/{pid}/mix", json={"mix_enabled": True})
            assert toggled.status_code == 200, toggled.text
            assert toggled.json()["mix_enabled"] is True

            tr_put = await c.put(
                f"/api/playlists/{pid}/transitions/{tid1}",
                json={"preset": "rise", "bars": 8},
            )
            assert tr_put.status_code == 200, tr_put.text
            assert tr_put.json() == {"preset": "rise", "bars": 8}

            page = await c.get(f"/api/playlists/{pid}")
            assert page.status_code == 200, page.text
            body = page.json()
            assert body["mix_enabled"] is True
            assert body["transitions"] == {str(tid1): {"preset": "rise", "bars": 8}}
            assert len(body["tracks"]) == 2
            assert body["tracks"][0]["file"]["bpm"] == 124
            assert body["tracks"][0]["file"]["musical_key"] == "Am"
            assert body["tracks"][1]["file"]["bpm"] == 126
            assert body["tracks"][1]["file"]["musical_key"] == "Em"
            etag1 = page.headers["etag"]

            # Resetting to default auto / 4 bars removes custom override and rotates ETag
            reset_put = await c.put(
                f"/api/playlists/{pid}/transitions/{tid1}",
                json={"preset": "auto", "bars": 4},
            )
            assert reset_put.status_code == 200
            page2 = await c.get(f"/api/playlists/{pid}", headers={"If-None-Match": etag1})
            assert page2.status_code == 200
            assert page2.json()["transitions"] == {}

            peaks = await c.get(f"/api/playlists/peaks/{tid1}")
            assert peaks.status_code == 200, peaks.text
            assert len(peaks.json()["peaks"]) == 160
            assert peaks.json()["length"] == 180.0
