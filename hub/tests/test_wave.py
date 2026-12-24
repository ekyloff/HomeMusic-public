"""«Моя волна» (app/mixes/wave.py, api/wave.py): picking (an artist once in 8 tracks, the mode's share, the session's
skips and likes, by sound), learning from the session's events, the session over the API — the first 5, the seed
first, events into the history, «Не нравится», the quiet download, the radio of a liked track, a restart.

The generators are fakes (`fake_sources`; the real ones and the filters are the mix's: test_mix_build.py,
test_mix_sources.py); Navidrome is the mock of test_mixes.py.
"""

from __future__ import annotations

import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
import respx
from sqlalchemy import select

from app.catalog.models import CatalogTrack
from app.mixes import build, candidates, wave, wave_events, wave_picking, wave_sources, wave_state
from app.mixes.taste import Profile, artist_key
from tests.support import FakeDeezer, app_client
from tests.test_mixes import ND, add_user, history, user_id

NOW = datetime(2026, 10, 23, 12, 0)


def tr(n: int, artist: str | None = None) -> CatalogTrack:
    a = artist or f"Артист {n}"
    return CatalogTrack(ref=f"dz:{n}", source="dz", id=str(n), title=f"Песня {n}", artist=a, artists=[a],
                        artist_ref=f"dz:a-{a}", duration_s=200)


def cand(n: int, artist: str | None = None, *, score: float = 1.0, familiar: bool = False) -> candidates.Cand:
    return candidates.Cand(track=tr(n, artist), gens={"ytm_radio": 0}, familiar=familiar, score=score)


def state(*cands: candidates.Cand, played: list[str] = ()) -> wave_state.State:
    st = wave_state.State()
    st.pool = {c.track.ref: c for c in cands}
    for i, a in enumerate(played):
        c = cand(90_000 + i, a)
        st.played.append(wave_picking._as_played(c))
    return st


def profile() -> Profile:
    return Profile(user_id=1, now=NOW)


# --- picking --------------------------------------------------------------------------------------------------------


def test_an_artist_plays_at_most_once_in_eight_tracks() -> None:
    # 3 songs of each of 8 artists; «A» and «B» played just now
    cands = [cand(i * 10 + k, f"Арт {chr(65 + i)}", score=10 - k - i / 10) for i in range(8) for k in range(3)]
    st = state(*cands, played=["Арт A", "Арт B"])

    got = wave_picking.pick(st, profile(), "discover", {}, n=5)

    seq = ["Арт A", "Арт B", *(c.track.artist for c in got)]
    assert len(got) == 5
    assert all(len(set(seq[i:i + 8])) == len(seq[i:i + 8]) for i in range(len(seq)))  # no artist twice in 8


def test_the_gap_gives_way_when_nothing_else_is_left() -> None:
    st = state(*(cand(i, "Арт A", score=5 - i / 10) for i in range(3)), *(cand(10 + i, "Арт B") for i in range(3)),
               played=["Арт A"])

    got = [c.track.artist for c in wave_picking.pick(st, profile(), "discover", {}, n=5)]

    assert got == ["Арт B", "Арт A", "Арт B", "Арт A", "Арт B"]  # never the same artist twice in a row


@pytest.mark.parametrize(("mode", "familiar"), [("normal", 1), ("favorites", 3), ("discover", 0), ("popular", 1)])
def test_the_mode_keeps_the_familiar_share(mode: str, familiar: int) -> None:
    st = state(*(cand(i, score=5, familiar=True) for i in range(10)), *(cand(100 + i, score=5) for i in range(10)))

    got = wave_picking.pick(st, profile(), mode, {}, n=5)

    assert sum(c.familiar for c in got) == familiar


def test_the_artist_of_a_wave_by_an_artist_plays_once_in_four() -> None:
    cands = [cand(i, "Кино", score=10 - i / 10) for i in range(6)] + [cand(100 + i, score=5) for i in range(12)]
    st = state(*cands)
    st.seed_artist = artist_key("Кино")

    got = [c.track.artist for c in wave_picking.pick(st, profile(), "discover", {}, n=12)]

    assert [i for i, a in enumerate(got) if a == "Кино"] == [0, 4, 8]


def test_feats_share_artist_gap_and_skip_penalty() -> None:
    feat = candidates.Cand(
        track=CatalogTrack(ref="dz:1", source="dz", id="1", title="ДИНАСТИЯ", artist="villian, madk1d",
                           artists=["villian", "madk1d"], duration_s=180),
        gens={"similar_artists": 0}, score=5.0,
    )
    solo = cand(2, "madk1d", score=4.9)
    others = [cand(10 + i, f"Арт {i}", score=1.0) for i in range(8)]
    st = state(solo, *others)
    st.played.append(wave_picking._as_played(feat))

    got = [c.track.ref for c in wave_picking.pick(st, profile(), "discover", {}, n=5)]

    assert "dz:2" not in got  # madk1d was just featured on villian, madk1d


def test_heavily_skipped_familiar_artist_yields_quota_to_unfamiliar() -> None:
    # Only familiar artist left is GSPD with 3 skips (negative value); fresh unfamiliar tracks must win even in normal mode.
    fam = [cand(i, "GSPD", score=1.0, familiar=True) for i in range(3)]
    fresh = [cand(100 + i, f"Новый {i}", score=1.0, familiar=False) for i in range(8)]
    st = state(*fam, *fresh)
    st.skips[artist_key("GSPD")] = 3

    got = wave_picking.pick(st, profile(), "normal", {}, n=5)

    assert all(c.track.artist != "GSPD" for c in got)


def test_liked_tracks_are_throttled_in_normal_mode() -> None:
    liked = [candidates.Cand(track=tr(i, f"Люб {i}"), gens={"favorites": i}, familiar=True, score=5.0) for i in range(5)]
    unheard_fam = [candidates.Cand(track=tr(50 + i, f"Знам {i}"), gens={"ytm_radio": i}, familiar=True, score=4.9)
                   for i in range(5)]
    fresh = [cand(100 + i, f"Новый {i}", score=4.0, familiar=False) for i in range(10)]
    st = state(*liked, *unheard_fam, *fresh)

    got = wave_picking.pick(st, profile(), "normal", {}, n=5)

    # Unheard songs of familiar artists beat pure favorites due to LIKED_DAMPING
    assert sum(set(c.gens) <= {"favorites", "stash"} for c in got) == 0


def test_popular_mode_boosts_higher_rank_tracks() -> None:
    niche = candidates.Cand(
        track=tr(1, "Нишевый").model_copy(update={"rank": 10}), gens={"ytm_radio": 0}, score=1.0,
    )
    hit = candidates.Cand(
        track=tr(2, "Хитовый").model_copy(update={"rank": 900_000}), gens={"ytm_radio": 0}, score=0.8,
    )
    st = state(niche, hit)

    got = [c.track.ref for c in wave_picking.pick(st, profile(), "popular", {}, n=2)]

    assert got == ["dz:2", "dz:1"]


def test_early_skips_lower_the_artist() -> None:
    st = state(cand(1, "Скучный", score=2.0), cand(2, "Другой", score=1.6))
    st.skips[artist_key("Скучный")] = 1

    assert [c.track.ref for c in wave_picking.pick(st, profile(), "discover", {}, n=2)] == ["dz:2", "dz:1"]


def test_sound_like_the_skipped_goes_down_like_the_liked_goes_up() -> None:
    st = state(cand(1, score=1.0), cand(2, score=1.0), cand(3, score=1.2))
    st.neg, st.pos = ["dz:skipped"], ["dz:liked"]
    vectors = {"dz:skipped": [1.0, 0.0], "dz:liked": [0.0, 1.0], "dz:1": [1.0, 0.0], "dz:2": [0.0, 1.0]}

    got = [c.track.ref for c in wave_picking.pick(st, profile(), "discover", vectors, n=3)]

    assert got == ["dz:2", "dz:3", "dz:1"]  # dz:3 has no vector: its score only


def test_disliked_since_it_came_in_is_not_picked() -> None:
    p = profile()
    p.disliked_ids.add("dz:1")
    p.disliked_artists.add(artist_key("Нелюбимый"))
    st = state(cand(1, score=9), cand(2, "Нелюбимый", score=8), cand(3, score=1))

    assert [c.track.ref for c in wave_picking.pick(st, p, "discover", {}, n=3)] == ["dz:3"]


def test_a_queued_track_is_not_swapped_for_a_hair_better_one() -> None:
    st = state(cand(1, score=1.0), cand(2, score=1.1))

    assert [c.track.ref for c in wave_picking.pick(st, profile(), "discover", {}, n=1, queued={"dz:1"})] == ["dz:1"]


def test_state_survives_its_json() -> None:
    st = state(cand(1), played=["Арт A"])
    st.out["dz:2"] = cand(2)
    st.skips, st.pos, st.heard = {"x": 1}, ["dz:1"], {"fp"}

    back = wave_state.State.load(st.dump())

    assert back.dump() == st.dump() and back.pool["dz:1"].track == st.pool["dz:1"].track


def test_the_pool_comes_from_the_seed_or_the_mix_generators(monkeypatch) -> None:
    from app.services import svc

    monkeypatch.setattr(svc, "deezer", FakeDeezer())
    p = profile()
    seed = tr(1)

    assert set(wave_sources.generators(p, seed, None, [])) == {"ytm_radio", "lastfm_similar", "yandex_similar", "deezer_radio"}
    assert set(wave_sources.generators(p, None, {"ref": "dz:1", "name": "Кино"}, [])) == {"deezer_radio", "favorites",
                                                                                   "ytm_radio"}
    songs = [tr(5, "Кино")]
    assert set(wave_sources.generators(p, None, {"ref": "dz:1", "name": "Кино", "songs": songs}, [])) == {
        "deezer_radio", "favorites", "artist_songs", "ytm_radio"}
    assert set(wave_sources.generators(p, None, {"ref": None, "name": "Кино", "songs": songs}, [])) == {
        "artist_songs", "ytm_radio"}  # no Deezer artist: the library songs and their radios
    own = wave_sources.generators(p, None, None, [])
    assert own.keys() == build.generators(p, []).keys() and "yandex_wave" in own  # the user's own: as a mix


def test_a_refill_takes_the_next_seeds_round_and_round() -> None:
    from app.mixes.taste import TasteTrack

    p = profile()
    for i in range(5):
        t = TasteTrack(key=f"dz:{i}", ref=f"dz:{i}", artist=f"Арт {i}", title=f"Песня {i}", score=5 - i,
                       last_event=NOW)
        p.tracks[t.key] = t
    st = wave_state.State(seeds_used=["dz:0"])

    rounds = [(wave_sources.refill_generators(p, st), list(st.seeds_used)) for _ in range(3)]

    assert set(rounds[0][0]) == {"ytm_radio", "lastfm_similar"}
    assert [r[1] for r in rounds] == [["dz:0", "dz:1", "dz:2", "dz:3"], ["dz:0", "dz:1", "dz:2", "dz:3", "dz:4"],
                                      ["dz:0", "dz:1", "dz:2"]]  # three new seeds a time, then all anew


# --- learning from the events ----------------------------------------------------------------------------------------


def event(kind: str, ref: str, position: float | None = None):
    from app.models.plays import PlayEvent

    return PlayEvent(kind=kind, ref=ref, position_s=position)


async def test_typed_subject_and_compensation_do_not_alias_a_track_in_v1_session():
    rt = wave_state.Runtime(user_id=1, mode="normal", state=state(), profile=profile())
    rt.state.out["dz:1"] = cand(1)
    album = event("like", "dz:1")
    album.target_type = "album"
    rollback = event("like", "dz:1")
    rollback.reverts_event_id = "failed-unlike"
    await wave_events.learn("s", rt, [album, rollback])
    assert not rt.state.pos and not rt.state.radios and not rt.state.played


async def test_events_start_tracks_and_early_skips_count(monkeypatch: pytest.MonkeyPatch) -> None:
    radios: list[str] = []

    async def radio_of(t):
        radios.append(t.ref)
        return []

    monkeypatch.setattr("app.mixes.wave_sources.radio_of", radio_of)
    rt = wave_state.Runtime(user_id=1, mode="normal", state=state(), profile=profile())
    st = rt.state
    for n, a in ((1, "Арт A"), (2, "Арт B"), (3, "Арт C")):
        st.out[f"dz:{n}"] = cand(n, a)

    await wave_events.learn("s", rt, [event("start", "dz:1"), event("skip", "dz:1", 12), event("start", "dz:2"),
                               event("skip", "dz:2", 95), event("like", "dz:3")])

    assert [x.ref for x in st.played] == ["dz:1", "dz:2"] and st.played[0].kind == "skip"
    assert st.skips == {artist_key("Арт A"): 1}  # left after 30 s: no penalty
    assert st.neg == ["dz:1"] and st.pos == ["dz:3"]
    assert "dz:3" in st.out  # a ♥ of a track ahead doesn't start it
    assert st.radios == radios == ["dz:3"]  # the radio of the liked one is asked


# --- the API --------------------------------------------------------------------------------------------------------


@pytest.fixture
async def env(hub_env, tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    from app import listen
    from app.main import create_app
    from app.services import svc

    prefetched: list[list[str]] = []
    warmed: list[list[str]] = []
    monkeypatch.setattr("app.listen.ahead.prefetch", lambda uid, refs: prefetched.append(list(refs)) or len(refs))
    monkeypatch.setattr(listen, "warm_light", lambda refs: warmed.append(list(refs)))
    nd = ND()
    app = create_app()
    async with app.router.lifespan_context(app):
        svc.deezer = FakeDeezer()
        with respx.mock(assert_all_called=False) as mock:
            mock.route(host="navidrome.test").mock(side_effect=nd.handler)
            async with app_client(app) as client:
                yield {"client": client, "nd": nd, "admin": await user_id("admin"), "prefetched": prefetched, "warmed": warmed}


def fake_sources(monkeypatch: pytest.MonkeyPatch, tracks: list[CatalogTrack],
                 radio: list[CatalogTrack] = ()) -> dict[str, Any]:
    """The pool's generators give `tracks`; the radio of a liked track gives `radio`."""
    seen: dict[str, Any] = {"seed": [], "radio": []}

    def gens(p, seed, seed_artist, seeds):
        seen["seed"].append(seed.ref if seed else seed_artist["ref"] if seed_artist else None)

        async def g():
            return list(tracks)

        return {"ytm_radio": g}

    async def radio_of(t):
        seen["radio"].append(t.ref)
        return list(radio)

    monkeypatch.setattr("app.mixes.wave_sources.generators", gens)
    monkeypatch.setattr("app.mixes.wave_sources.radio_of", radio_of)
    monkeypatch.setattr("app.mixes.wave_pool.refill_generators", lambda p, st: {})
    return seen


def ev(kind: str, ref: str, position: float | None = None) -> dict[str, Any]:
    return {"event_id": uuid.uuid4().hex, "ts": datetime.now(UTC).isoformat(), "kind": kind, "ref": ref,
            "position_s": position, "duration_s": 200, "client": "pwa"}


async def test_nothing_to_start_from(env) -> None:
    r = await env["client"].post("/api/wave/start", json={})

    assert r.status_code == 409, r.text


async def test_offline_reserve_reads_the_personal_wave_without_consuming_it(env, monkeypatch) -> None:
    from app.db import session_scope
    from app.models.accounts import User
    from app.models.mixes import WaveSession

    c, me = env["client"], env["admin"]
    assert (await c.post("/api/wave/reserve", json={"limit": 10})).json() == []
    await history(me)
    fake_sources(monkeypatch, [tr(5000 + i) for i in range(30)])
    first = (await c.post("/api/wave/start", json={})).json()
    sid = first["session_id"]
    exclude = first["tracks"][0]["ref"]
    async with session_scope() as s:
        original = (await s.get(WaveSession, sid)).state_json
    prefetched = len(env["prefetched"])
    for _ in range(2):
        response = await c.post("/api/wave/reserve", json={"limit": 10, "session_id": sid, "exclude": [exclude]})
        assert response.status_code == 200, response.text
        refs = [t["ref"] for t in response.json()]
        assert len(set(refs)) == 10 and exclude not in refs
    assert len(env["prefetched"]) == prefetched
    async with session_scope() as s:
        row = await s.get(WaveSession, sid)
        assert row.state_json == original and row.next_calls == 0
        s.add(WaveSession(id="other-radio", user_id=me, seed_json={"ref": "dz:other"}, state_json=original))
    # A more recent radio session does not take over the personal reserve.
    response = await c.post("/api/wave/reserve", json={"limit": 10, "session_id": "other-radio", "exclude": [exclude]})
    assert [t["ref"] for t in response.json()] == refs
    other_id = await add_user("other")
    async with session_scope() as s:
        other = await s.get(User, other_id)
        assert await wave_picking.reserve(s, other, 10, set(), sid) == []


async def test_offline_reserve_bootstraps_cold_pool_and_scales_past_session_pool(env, monkeypatch) -> None:
    from app.db import session_scope
    from app.models.mixes import WaveSession

    c, me = env["client"], env["admin"]
    await history(me)
    batches = [
        [tr(6000 + i, f"Холодный {i}") for i in range(25)],
        [tr(6100 + i, f"ДоборA {i}") for i in range(40)],
        [tr(6200 + i, f"ДоборB {i}") for i in range(40)],
    ]
    call_idx = {"n": 0}

    def gens(p, seed, seed_artist, seeds):
        idx = min(call_idx["n"], len(batches) - 1)
        call_idx["n"] += 1

        async def g():
            return list(batches[idx])

        return {"ytm_radio": g}

    monkeypatch.setattr("app.mixes.wave_sources.generators", gens)

    # 1. Cold reserve works without any prior /api/wave/start session.
    cold = await c.post("/api/wave/reserve", json={"limit": 20, "exclude": [f"dz:{9000 + i}" for i in range(450)]})
    assert cold.status_code == 200, cold.text
    cold_refs = [t["ref"] for t in cold.json()]
    assert len(set(cold_refs)) == 20

    # 2. When an active session's pool is smaller than requested limit (after large exclude), reserve expands in memory
    #    without mutating the persisted WaveSession state_json.
    started = (await c.post("/api/wave/start", json={})).json()
    sid = started["session_id"]
    async with session_scope() as s:
        original = (await s.get(WaveSession, sid)).state_json
    large = await c.post(
        "/api/wave/reserve",
        json={"limit": 50, "session_id": sid, "exclude": [f"dz:{6000 + i}" for i in range(20)]},
    )
    assert large.status_code == 200, large.text
    large_refs = [t["ref"] for t in large.json()]
    assert len(set(large_refs)) == 50
    async with session_scope() as s:
        row = await s.get(WaveSession, sid)
        assert row.state_json == original and row.next_calls == 0


async def test_a_wave_hands_out_five_and_learns_from_what_was_played(env, monkeypatch) -> None:
    from app.db import session_scope
    from app.library.owned import quiet
    from app.models.downloads import DownloadItem
    from app.models.plays import PlayEvent

    c, me = env["client"], env["admin"]
    await history(me)
    seen = fake_sources(monkeypatch, [tr(5000 + i) for i in range(30)], radio=[tr(7000, "Из радио")])

    r = await c.post("/api/wave/start", json={})
    assert r.status_code == 200, r.text
    w = r.json()
    sid, tracks = w["session_id"], w["tracks"]
    assert w["title"] == "Моя волна" and len(tracks) == 5 and seen["seed"] == [None]
    assert len({t["artist"] for t in tracks}) == 5
    assert env["prefetched"][-1] == [t["ref"] for t in tracks if not t["owned"]]  # files picked ahead
    # their light copies (app.light) are made ahead too: a library song by its id, the others by their refs
    assert len(env["warmed"][-1]) == 5 and set(env["prefetched"][-1]) <= set(env["warmed"][-1])

    first = tracks[0]
    r = await c.post(f"/api/wave/{sid}/next", json={
        "played": [ev("start", first["ref"]), ev("finish", first["ref"], 200)],
        "queued": [t["ref"] for t in tracks[1:]]})
    assert r.status_code == 200, r.text
    w2 = r.json()
    refs = [t["ref"] for t in w2["tracks"]]
    assert w2["recorded"]["accepted"] == 2 and len(refs) == 5
    assert first["ref"] not in refs  # played: never again
    assert seen["radio"] == [first["ref"]] and "dz:7000" in refs  # the radio of the finished track joined the pool
    assert next(t for t in w2["tracks"] if t["ref"] == "dz:7000")["generator"] == "session_radio"
    async with session_scope() as s:
        events = list((await s.execute(select(PlayEvent).where(PlayEvent.user_id == me))).scalars())
        dl = (await s.execute(select(DownloadItem).where(DownloadItem.status == "queued"))).scalar_one()
    assert {e.context for e in events if e.ref == first["ref"]} == {f"wave:{sid}"}
    # played to its end: downloaded quietly (not in «Загрузки»)
    assert dl.query_json["meta"]["track_ref"] == first["ref"] and dl.query_json["wave"] == {"session": sid}
    assert quiet(dl.query_json)


async def test_an_event_sent_through_plays_first_gets_the_wave_context(env, monkeypatch) -> None:
    from app.db import session_scope
    from app.models.plays import PlayEvent

    c = env["client"]
    await history(env["admin"])
    fake_sources(monkeypatch, [tr(5000 + i) for i in range(10)])
    w = (await c.post("/api/wave/start", json={})).json()
    e = {**ev("start", w["tracks"][0]["ref"]), "context": "other"}
    assert (await c.post("/api/plays/events", json={"events": [e]})).status_code == 200

    r = await c.post(f"/api/wave/{w['session_id']}/next", json={"played": [e]})

    assert r.json()["recorded"]["duplicates"] == 1
    async with session_scope() as s:
        row = (await s.execute(select(PlayEvent).where(PlayEvent.event_id == e["event_id"]))).scalar_one()
    assert row.context == f"wave:{w['session_id']}"


async def test_the_answer_replaces_the_queue(env, monkeypatch) -> None:
    c = env["client"]
    await history(env["admin"])
    fake_sources(monkeypatch, [tr(5000 + i) for i in range(30)])
    w = (await c.post("/api/wave/start", json={})).json()
    sid, refs = w["session_id"], [t["ref"] for t in w["tracks"]]

    # It plays the first, skips two before they start, and keeps the last two queued.
    played = (await c.post(f"/api/wave/{sid}/next", json={"played": [ev("start", refs[0])],
                                                        "queued": refs[3:]})).json()["tracks"]

    next_refs = [t["ref"] for t in played]
    assert next_refs[:2] == refs[3:] and set(next_refs).isdisjoint(refs[:3])
    # Fast skips consumed the entire queue before any of the remaining tracks could start.
    row = (await c.post(f"/api/wave/{sid}/next", json={"queued": []})).json()
    assert row["tracks"] and {t["ref"] for t in row["tracks"]}.isdisjoint([*refs, *next_refs])


def test_an_offered_track_is_not_repeated_under_a_different_catalog_name() -> None:
    original = cand(1)
    original.library_track_id = 100
    alias = cand(2)
    alias.library_track_id = 100
    other = cand(3)
    st = state(original, alias, other)
    assert wave_picking.pick(st, profile(), "normal", {}) == [original, other]
    st.out[original.track.ref] = st.pool.pop(original.track.ref)
    st.offered.update(wave_state._recording_keys(original))
    restored = wave_state.State.load(st.dump())
    assert [c.track.ref for c in wave_picking.pick(restored, profile(), "normal", {})] == [other.track.ref]


async def test_dislikes_during_the_wave_keep_tracks_and_artists_out(env, monkeypatch) -> None:
    c = env["client"]
    await history(env["admin"])
    pool = [tr(5000 + i, f"Арт {i % 10}") for i in range(30)]
    fake_sources(monkeypatch, pool)
    w = (await c.post("/api/wave/start", json={})).json()
    sid, tracks = w["session_id"], w["tracks"]
    bad = tracks[1]

    # «Не нравится» the artist from the track menu, the track ahead through an event of the session
    assert (await c.post("/api/dislikes", json={"artist_ref": bad["artist_ref"], "artist": bad["artist"]})
            ).status_code == 200
    r = await c.post(f"/api/wave/{sid}/next", json={"played": [ev("dislike", tracks[2]["ref"])],
                                                     "queued": [t["ref"] for t in tracks]})

    got = r.json()["tracks"]
    assert got and all(t["artist"] != bad["artist"] for t in got)
    assert tracks[2]["ref"] not in [t["ref"] for t in got]


async def test_a_wave_by_track_starts_with_it(env, monkeypatch) -> None:
    c = env["client"]
    seen = fake_sources(monkeypatch, [tr(5000 + i) for i in range(10)])

    r = await c.post("/api/wave/start", json={"seed": {"ref": "dz:100"}, "mode": "discover"})

    assert r.status_code == 200, r.text
    w = r.json()
    assert w["title"] == "Волна по треку «Группа крови»" and w["seed"]["ref"] == "dz:100"
    assert w["tracks"][0]["ref"] == "dz:100" and w["tracks"][0]["generator"] == "seed"
    assert seen["seed"] == ["dz:100"] and len(w["tracks"]) == 5  # no history needed


async def test_a_wave_by_search_file_keeps_the_file_and_continues_after_restart(env, monkeypatch) -> None:
    from app.listen import state
    from app.services import svc
    from tests.support import cand as file_candidate

    c = env["client"]
    file = file_candidate("serenade", "https://hitmoz.test/audio/serenade.mp3", title="Serenade").model_copy(
        update={"artist": "Travis Scott", "cover_url": "https://hitmoz.test/cover.jpg"})
    ref = "file:hitmoz:serenade"
    await state.remember_files([file])
    # An unreleased song can have no catalog record. Its exact file still starts the wave.
    svc.deezer = None
    seen = fake_sources(monkeypatch, [tr(5000 + i) for i in range(10)])

    response = await c.post("/api/wave/start", json={"seed": {"ref": ref}})

    assert response.status_code == 200, response.text
    out = response.json()
    first = out["tracks"][0]
    assert out["seed"]["ref"] == ref and out["title"] == "Волна по треку «Serenade»"
    assert (first["ref"], first["source"], first["artist"], first["title"]) == (
        ref, "file", "Travis Scott", "Serenade")
    assert first["cover_url"] == file.cover_url and first["generator"] == "seed"
    assert seen["seed"] == [ref] and ref in env["prefetched"][-1]
    await wave.reset()
    response = await c.post(f"/api/wave/{out['session_id']}/next", json={
        "played": [ev("start", ref)], "queued": [t["ref"] for t in out["tracks"][1:]]})
    assert response.status_code == 200, response.text
    assert response.json()["recorded"]["accepted"] == 1
    assert response.json()["tracks"] and all(t["ref"] != ref for t in response.json()["tracks"])


async def test_a_wave_rejects_an_unknown_search_file(env) -> None:
    response = await env["client"].post("/api/wave/start", json={"seed": {"ref": "file:hitmoz:unknown"}})
    assert response.status_code == 404, response.text
    assert "повторите поиск" in response.json()["detail"]


async def test_a_wave_by_a_navidrome_artist_takes_its_songs_and_its_deezer_artist(env, monkeypatch) -> None:
    from tests.test_mixes import add_track

    c, nd = env["client"], env["nd"]
    await add_track(100)  # nd100 is Deezer's dz:100
    nd.artists["ar1"] = {"id": "ar1", "name": "Кино", "album": [{"id": "al1"}, {"id": "al2"}]}
    nd.albums["al1"] = {"id": "al1", "song": [
        {"id": "nd100", "title": "Песня 100", "artist": "Кино", "artistId": "ar1"},
        {"id": "s2", "title": "Кукушка", "artist": "Кино", "artistId": "ar1", "duration": 400},
        {"id": "s3", "title": "Чужая", "artist": "Другой", "artistId": "ar9"}]}  # a compilation's other artist
    nd.albums["al2"] = {"id": "al2", "song": [
        {"id": "s4", "title": "Вместе", "artist": "Кино feat. Гость", "artistId": "ar7",
         "artists": [{"id": "ar1"}, {"id": "ar8"}]}]}
    from app.services import svc

    async def search(q, kinds=("artist", "album", "track"), limit=10):
        from app.catalog.models import SearchResults

        return SearchResults(artists=[svc.deezer.artist("2", "Кино-2"), svc.deezer.artist("1", "КИНО")])

    monkeypatch.setattr(svc.deezer, "search", search)
    got: list[dict[str, Any]] = []
    fake_sources(monkeypatch, [tr(5000 + i) for i in range(10)])
    fake = wave_sources.generators
    monkeypatch.setattr("app.mixes.wave_sources.generators", lambda p, seed, artist, seeds: got.append(artist) or fake(
        p, seed, artist, seeds))

    r = await c.post("/api/wave/start", json={"seed": {"nd_artist_id": "ar1"}, "mode": "discover"})

    assert r.status_code == 200, r.text
    w = r.json()
    assert w["title"] == "Волна: Кино" and w["seed"] == {"artist_ref": "dz:1", "artist": "Кино", "nd_artist_id": "ar1",
                                                         "ref": None, "nd_song_id": None, "title": None}
    assert got[0]["ref"] == "dz:1"  # the exact name among Deezer's artists
    assert {t.ref for t in got[0]["songs"]} == {"dz:100", "nd:s2", "nd:s4"}  # not the compilation's other artist
    st = wave_state._rt[w["session_id"]].state
    assert st.seed_artist == artist_key("Кино")
    assert (await c.post("/api/wave/start", json={"seed": {"nd_artist_id": "nope"}})).status_code == 404


async def test_artist_from_library_track_resolves_and_survives_restart(env, monkeypatch) -> None:
    c, nd = env["client"], env["nd"]
    nd.songs["song"] = {"id": "song", "artistId": "ar1"}
    nd.songs["noartist"] = {"id": "noartist"}
    nd.artists["ar1"] = {"id": "ar1", "name": "Кино", "album": []}
    fake_sources(monkeypatch, [tr(5000 + i) for i in range(10)])
    response = await c.post("/api/wave/start", json={"seed": {"nd_song_id": "song", "by_artist": True}})
    assert response.status_code == 200, response.text
    out = response.json()
    assert out["seed"]["nd_artist_id"] == "ar1"
    await wave.reset()
    next_response = await c.post(f"/api/wave/{out['session_id']}/next", json={})
    assert next_response.status_code == 200 and next_response.json()["seed"]["nd_artist_id"] == "ar1"
    for song in ("missing", "noartist"):
        assert (await c.post("/api/wave/start", json={"seed": {"nd_song_id": song, "by_artist": True}})).status_code == 404


async def test_a_session_outlives_a_restart_but_not_another_user(env, monkeypatch) -> None:
    c = env["client"]
    await history(env["admin"])
    fake_sources(monkeypatch, [tr(5000 + i) for i in range(30)])
    w = (await c.post("/api/wave/start", json={})).json()
    sid, first = w["session_id"], w["tracks"][0]["ref"]
    await c.post(f"/api/wave/{sid}/next", json={"played": [ev("start", first)]})

    await wave.reset()  # the Hub restarted: the session loads from its row, the profile is made again
    r = await c.post(f"/api/wave/{sid}/next", json={})

    assert r.status_code == 200, r.text
    assert len(r.json()["tracks"]) == 5 and first not in [t["ref"] for t in r.json()["tracks"]]
    assert (await c.post("/api/wave/nope/next", json={})).status_code == 404
    from app.db import session_scope
    from app.models.accounts import User

    async with session_scope() as s:
        other = await s.get(User, await add_user("other"))
    for _ in range(2):  # from memory and from the row
        with pytest.raises(wave_state.WaveError):
            await wave.next_batch(other, sid, [], [])
        await wave.reset()


async def test_an_idle_session_is_over(env, monkeypatch) -> None:
    from app.db import session_scope
    from app.models.mixes import WaveSession

    c = env["client"]
    await history(env["admin"])
    fake_sources(monkeypatch, [tr(5000 + i) for i in range(10)])
    sid = (await c.post("/api/wave/start", json={})).json()["session_id"]
    await wave.reset()
    async with session_scope() as s:
        (await s.get(WaveSession, sid)).updated_at = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=2)

    assert (await c.post(f"/api/wave/{sid}/next", json={})).status_code == 404


async def test_settle_clears_finished_tasks_before_their_callbacks_run(monkeypatch):
    """A completed gather may return without yielding to scheduled discard callbacks."""
    import asyncio
    from types import SimpleNamespace

    class GuardedTasks(set):
        # Bound the old synchronous busy loop so this regression fails without hanging pytest.
        checks = 0

        def __bool__(self):
            self.checks += 1
            assert self.checks <= 2, "settle keeps revisiting completed tasks without yielding"
            return len(self) > 0

    task = asyncio.get_running_loop().create_future()
    task.set_result(None)
    tasks = GuardedTasks([task])
    task.add_done_callback(tasks.discard)
    monkeypatch.setitem(wave_state._rt, "finished-task-test", SimpleNamespace(tasks=tasks))

    await wave.settle("finished-task-test")

    assert len(tasks) == 0


async def test_v2_wave_refreshes_profile_pins_model_and_does_not_relearn_after_restart(env, monkeypatch):
    from app.config import get_settings
    from app.db import session_scope
    from app.models.mixes import WaveSession

    cfg = get_settings().cfg.mixes
    monkeypatch.setattr(cfg, "taste_model", "v2")
    c, me = env["client"], env["admin"]
    await history(me)
    fake_sources(monkeypatch, [tr(5000 + i) for i in range(30)])
    result = await c.post("/api/wave/start", json={})
    assert result.status_code == 200, result.text
    initial = result.json()
    sid, first = initial["session_id"], initial["tracks"][0]["ref"]
    outcome = ev("finish", first, 200)
    result = await c.post(f"/api/wave/{sid}/next", json={"played": [outcome]})
    assert result.status_code == 200, result.text
    await wave.settle(sid)
    async with session_scope() as s:
        saved = (await s.get(WaveSession, sid)).state_json
    assert saved["taste_model"] == "v2" and saved["positive_weights"] == {first: 2}
    old_profile = wave_state._rt[sid].profile
    # A separate menu action, not submitted through wave.next, must affect its old queued pool.
    bad = result.json()["tracks"][0]["ref"]
    assert (await c.post("/api/dislikes", json={"ref": bad})).status_code == 200
    changed = await c.post(f"/api/wave/{sid}/next", json={})
    assert changed.status_code == 200, changed.text
    assert bad not in [t["ref"] for t in changed.json()["tracks"]]
    assert wave_state._rt[sid].profile is not old_profile
    monkeypatch.setattr(cfg, "taste_model", "v1")
    await wave.reset()
    replay = await c.post(f"/api/wave/{sid}/next", json={"played": [outcome]})
    assert replay.status_code == 200, replay.text
    assert replay.json()["recorded"]["duplicates"] == 1
    await wave.settle(sid)
    async with session_scope() as s:
        restored = (await s.get(WaveSession, sid)).state_json
    assert restored["taste_model"] == "v2" and restored["positive_weights"] == saved["positive_weights"]


async def test_event_id_cannot_be_moved_between_wave_sessions(env, monkeypatch):
    from app.db import session_scope
    from app.models.plays import PlayEvent

    c = env["client"]
    await history(env["admin"])
    fake_sources(monkeypatch, [tr(5000 + i) for i in range(30)])
    first = (await c.post("/api/wave/start", json={})).json()
    second = (await c.post("/api/wave/start", json={})).json()
    e = ev("skip", first["tracks"][0]["ref"], 10)
    assert (await c.post(f"/api/wave/{first['session_id']}/next", json={"played": [e]})).status_code == 200
    assert (await c.post(f"/api/wave/{second['session_id']}/next", json={"played": [e]})).status_code == 200
    assert not wave_state._rt[second["session_id"]].state.skips
    async with session_scope() as s:
        row = (await s.execute(select(PlayEvent).where(PlayEvent.event_id == e["event_id"]))).scalar_one()
    assert row.context == f"wave:{first['session_id']}"


async def test_legacy_state_bootstraps_seen_journal_without_replaying_old_skip(env, monkeypatch):
    from app.db import session_scope
    from app.models.mixes import WaveSession

    c = env["client"]
    await history(env["admin"])
    fake_sources(monkeypatch, [tr(5000 + i) for i in range(30)])
    first = (await c.post("/api/wave/start", json={})).json()
    sid = first["session_id"]
    e = ev("skip", first["tracks"][0]["ref"], 10)
    assert (await c.post(f"/api/wave/{sid}/next", json={"played": [e]})).status_code == 200
    await wave.settle(sid)
    before = dict(wave_state._rt[sid].state.skips)
    async with session_scope() as s:
        row = await s.get(WaveSession, sid)
        row.state_json = {k: v for k, v in row.state_json.items() if k not in ("seen", "version", "taste_model")}
    await wave.reset()
    again = await c.post(f"/api/wave/{sid}/next", json={"played": [e]})
    assert again.status_code == 200, again.text
    assert wave_state._rt[sid].state.skips == before and wave_state._rt[sid].state.taste_model == "v1"


# --- analytics: what is kept of a session, never read by the wave --------------------------


async def wave_row(sid: str):
    from app.db import session_scope
    from app.models.mixes import WaveSession

    async with session_scope() as s:
        return await s.get(WaveSession, sid)


async def wave_items(sid: str) -> list:
    from app.db import session_scope
    from app.models.mixes import WaveItem

    async with session_scope() as s:
        return list((await s.execute(select(WaveItem).where(WaveItem.session_id == sid)
                                     .order_by(WaveItem.position))).scalars())


async def test_a_start_keeps_where_and_by_what_client_it_was_started(env, monkeypatch) -> None:
    c = env["client"]
    await history(env["admin"])
    fake_sources(monkeypatch, [tr(5000 + i) for i in range(10)])
    body = {"mode": "discover", "origin": "home_card", "client": "pwa-app", "restart_of": "0123456789abcdef"}

    r = await c.post("/api/wave/start", json=body)
    plain = await c.post("/api/wave/start", json={})

    assert r.status_code == 200 and plain.status_code == 200, r.text
    row = await wave_row(r.json()["session_id"])
    assert (row.origin, row.client, row.restart_of, row.taste_model) == ("home_card", "pwa-app",
                                                                         "0123456789abcdef", "v1")
    assert row.request_json == body and row.next_calls == 0 and row.cleared_at is None
    old = await wave_row(plain.json()["session_id"])
    assert (old.origin, old.client, old.restart_of, old.request_json) == (None, None, None, {})


@pytest.mark.parametrize("origin", ["home card", "Home_card", "1home", "a" * 33, ""],
                         ids=["space", "capitals", "digit_first", "too_long", "empty"])
async def test_a_bad_origin_is_refused(env, origin: str) -> None:
    r = await env["client"].post("/api/wave/start", json={"origin": origin})

    assert r.status_code == 422, r.text


async def test_an_old_session_is_cleared_to_a_summary_not_deleted(env, monkeypatch) -> None:
    from app.db import session_scope
    from app.models.mixes import WaveSession

    c = env["client"]
    await history(env["admin"])
    fake_sources(monkeypatch, [tr(5000 + i) for i in range(30)])
    old = (await c.post("/api/wave/start", json={})).json()["session_id"]
    fresh = (await c.post("/api/wave/start", json={})).json()["session_id"]
    async with session_scope() as s:
        row = await s.get(WaveSession, old)
        row.updated_at = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=8)
        row.state_json = {**row.state_json, "started": 3, "skips": {"a": 1}}

    wave._last_clear_at = 0.0
    wave._clear_task = None
    assert (await c.post("/api/wave/start", json={})).status_code == 200  # a start schedules background cleanup
    if wave._clear_task is not None:
        await wave._clear_task

    cleared = await wave_row(old)
    assert cleared is not None and cleared.cleared_at is not None
    assert cleared.state_json["cleared"] is True and cleared.state_json["started"] == 3
    assert not {"pool", "out", "played", "seen", "signals"} & set(cleared.state_json)
    assert len(await wave_items(old)) == 5  # what it handed out stays
    assert "pool" in (await wave_row(fresh)).state_json and (await wave_row(fresh)).cleared_at is None
    # over, from memory as from the row; its summary still loads
    assert (await c.post(f"/api/wave/{old}/next", json={})).status_code == 404
    await wave.reset()
    assert (await c.post(f"/api/wave/{old}/next", json={})).status_code == 404
    assert wave_state.State.load(cleared.state_json).started == 3


async def test_handed_out_tracks_are_recorded_once_and_counted_again(env, monkeypatch) -> None:
    c = env["client"]
    await history(env["admin"])
    fake_sources(monkeypatch, [tr(5000 + i) for i in range(30)])
    w = (await c.post("/api/wave/start", json={})).json()
    sid, first = w["session_id"], [t["ref"] for t in w["tracks"]]

    items = await wave_items(sid)
    assert [x.ref for x in items] == first and [x.position for x in items] == [0, 1, 2, 3, 4]
    assert all(x.handed_count == 1 and x.generator == "ytm_radio" and x.value is not None and x.user_id == env["admin"]
               for x in items)
    assert all(x.title == f"Песня {x.ref[3:]}" and x.key == x.ref and x.gens == {"ytm_radio": int(x.ref[3:]) - 5000}
               for x in items)

    r = await c.post(f"/api/wave/{sid}/next", json={"played": [ev("skip", first[0], 5)], "queued": first[1:]})
    assert r.status_code == 200, r.text
    second = [t["ref"] for t in r.json()["tracks"]]

    items = {x.ref: x for x in await wave_items(sid)}
    again = set(second) & set(first)
    assert again and all(items[ref].handed_count == 2 for ref in again)
    assert items[first[0]].handed_count == 1  # played: not handed out again
    assert sorted(items[ref].position for ref in set(second) - set(first)) == list(range(5, 5 + len(set(second) - set(first))))
    assert (await wave_row(sid)).next_calls == 1


async def test_a_failing_analytics_write_does_not_break_the_wave(env, monkeypatch) -> None:
    c = env["client"]
    await history(env["admin"])
    fake_sources(monkeypatch, [tr(5000 + i) for i in range(30)])

    async def broken(*args, **kwargs):
        raise RuntimeError("disk full")

    monkeypatch.setattr(wave, "save_items", broken)
    r = await c.post("/api/wave/start", json={})

    assert r.status_code == 200, r.text
    sid = r.json()["session_id"]
    assert len(r.json()["tracks"]) == 5 and len((await wave_row(sid)).state_json["out"]) == 5
    assert await wave_items(sid) == []
    nxt = await c.post(f"/api/wave/{sid}/next", json={})
    assert nxt.status_code == 200 and len(nxt.json()["tracks"]) == 5, nxt.text


async def test_launch_fields_of_the_wave_events_are_stored(env, monkeypatch) -> None:
    from app.db import session_scope
    from app.models.plays import PlayEvent

    c = env["client"]
    await history(env["admin"])
    fake_sources(monkeypatch, [tr(5000 + i) for i in range(10)])
    w = (await c.post("/api/wave/start", json={})).json()
    sid = w["session_id"]
    e = {**ev("start", w["tracks"][0]["ref"]), "launch_id": f"wave:{sid}", "launch_origin": "wave"}

    r = await c.post(f"/api/wave/{sid}/next", json={"played": [e, {**ev("start", w["tracks"][1]["ref"]),
                                                                    "launch_origin": "Bad origin"}]})

    assert r.status_code == 200 and r.json()["recorded"]["accepted"] == 1, r.text
    async with session_scope() as s:
        row = (await s.execute(select(PlayEvent).where(PlayEvent.event_id == e["event_id"]))).scalar_one()
    assert (row.context, row.launch_id, row.launch_origin) == (f"wave:{sid}", f"wave:{sid}", "wave")


async def test_slow_session_radio_joins_in_background_when_pool_is_stocked(env, monkeypatch) -> None:
    import asyncio
    import time

    c = env["client"]
    await history(env["admin"])
    gate = asyncio.Event()

    async def slow_radio(_t):
        await gate.wait()
        return [tr(7777, "Медленное радио")]

    fake_sources(monkeypatch, [tr(5000 + i) for i in range(30)])
    monkeypatch.setattr("app.mixes.wave_sources.radio_of", slow_radio)
    w = (await c.post("/api/wave/start", json={})).json()
    sid, first = w["session_id"], w["tracks"][0]

    t0 = time.monotonic()
    r = await c.post(f"/api/wave/{sid}/next", json={
        "played": [ev("start", first["ref"]), ev("finish", first["ref"], 200)],
        "queued": [t["ref"] for t in w["tracks"][1:]],
    })
    elapsed = time.monotonic() - t0
    assert r.status_code == 200 and r.json()["pending"] is True and elapsed < 3.0
    gate.set()
    await wave.settle(sid)
    assert "dz:7777" in wave_state._rt[sid].state.pool


async def test_personal_wave_waits_for_unfamiliar_sources_past_instant_favorites(env, monkeypatch) -> None:
    import asyncio

    c = env["client"]
    await history(env["admin"])

    def gens(p, seed, seed_artist, seeds):
        async def instant_favs():
            # Mark all tracks as from the user's known artist so `build.keep` flags them familiar.
            return [tr(8000 + i, "Артист 1") for i in range(25)]

        async def slow_radio():
            await asyncio.sleep(0.05)
            return [tr(9000 + i, f"Свежий {i}") for i in range(15)]

        return {"favorites": instant_favs, "ytm_radio": slow_radio}

    monkeypatch.setattr("app.mixes.wave_sources.generators", gens)
    monkeypatch.setattr("app.mixes.build.keep", lambda cand_, p, cfg: (setattr(cand_, "familiar", cand_.track.ref.startswith("dz:8")) or True))
    r = await c.post("/api/wave/start", json={"mode": "normal"})

    assert r.status_code == 200, r.text
    tracks = r.json()["tracks"]
    assert len(tracks) == 5
    # Must have waited ~50 ms for `ytm_radio` instead of returning 5/5 instant `favorites`.
    assert sum(not t["familiar"] for t in tracks) >= 4


async def test_live_mode_switch_on_next(env, monkeypatch) -> None:
    c = env["client"]
    await history(env["admin"])
    fake_sources(monkeypatch, [tr(5000 + i) for i in range(30)])
    w = (await c.post("/api/wave/start", json={"mode": "normal"})).json()
    sid = w["session_id"]

    r = await c.post(f"/api/wave/{sid}/next", json={"mode": "popular", "queued": [t["ref"] for t in w["tracks"]]})

    assert r.status_code == 200, r.text
    assert r.json()["mode"] == "popular"
    assert (await wave_row(sid)).mode == "popular"
    # Settings endpoint also accepts `popular`.
    put = await c.put("/api/mixes/settings", json={"mode": "popular"})
    assert put.status_code == 200 and put.json()["mode"] == "popular"


async def test_v2_vectors_enqueues_deezer_previews_in_background(monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio
    import time

    from app.mixes.taste_math import V2Profile

    gate = asyncio.Event()

    async def slow_preview(_track):
        await gate.wait()
        return "https://preview.test/1.mp3"

    async def fake_geometry(p, cands, extra):
        return {}

    from app.mixes.embedder import GeometryDiagnostics, GeometryProfile

    monkeypatch.setattr("app.mixes.build._preview", slow_preview)
    monkeypatch.setattr("app.mixes.wave_picking.geometry_scores", fake_geometry)
    p = V2Profile(user_id=1, now=NOW)
    p.geometry = GeometryProfile(
        model="m", space_id="s", dim=4, facets=[], negatives=[], missing=[],
        diagnostics=GeometryDiagnostics(available=0, zero_residual=[], invalid=[]),
    )
    st = state(cand(1, "Арт 1"))
    st.taste_model = "v2"
    rt = wave_state.Runtime(user_id=1, mode="normal", state=st, profile=p)

    t0 = time.monotonic()
    await wave_picking._vectors(rt)
    elapsed = time.monotonic() - t0
    assert elapsed < 0.5  # never blocks waiting for slow Deezer preview fetches
    assert not rt.tasks and len(rt.bg_tasks) == 1  # tracked separately so `pending` stays False
    for t in list(rt.bg_tasks):
        t.cancel()


async def test_v2_popular_suppresses_boost_for_unscored_and_enqueues_ym_fallback(monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio

    from app.mixes.embedder import GeometryDiagnostics, GeometryProfile
    from app.mixes.taste_math import V2Profile

    st = wave_state.State(taste_model="v2", space={"model": "m", "space_id": "s", "dim": 4})
    unscored_hit = cand(1, "Попса")
    unscored_hit.track = unscored_hit.track.model_copy(update={"rank": 1_000_000})
    unscored_hit.score = 0.8
    unscored_hit.sim = None
    scored_ok = cand(2, "Свой вайб")
    scored_ok.track = scored_ok.track.model_copy(update={"rank": 100})
    scored_ok.score = 1.0
    scored_ok.sim = 0.1
    st.pool = {unscored_hit.track.ref: unscored_hit, scored_ok.track.ref: scored_ok}
    assert [c.track.ref for c in wave_picking.pick(st, profile(), "popular", {}, n=2)] == ["dz:2", "dz:1"]

    seen_refs: list[str] = []

    async def fake_preview(track):
        seen_refs.append(track.ref)
        return None

    async def fake_geometry(p, cands, extra):
        return {}

    monkeypatch.setattr("app.mixes.build.preview_for_embed", fake_preview)
    monkeypatch.setattr("app.mixes.wave_picking.geometry_scores", fake_geometry)
    p = V2Profile(user_id=1, now=NOW)
    p.geometry = GeometryProfile(
        model="m", space_id="s", dim=4, facets=[], negatives=[], missing=[],
        diagnostics=GeometryDiagnostics(available=0, zero_residual=[], invalid=[]),
    )
    ym_cand = candidates.Cand(
        track=CatalogTrack(ref="ym:42", source="ym", id="42", title="Track", artist="Artist", duration_s=200),
        gens={"yandex_similar": 0}, score=1.0,
    )
    st2 = state(ym_cand)
    st2.taste_model = "v2"
    rt = wave_state.Runtime(user_id=1, mode="normal", state=st2, profile=p)
    await wave_picking._vectors(rt)
    assert len(rt.bg_tasks) == 1
    await asyncio.gather(*list(rt.bg_tasks), return_exceptions=True)
    assert seen_refs == ["ym:42"]


async def test_personal_wave_waits_for_accurate_source_past_fast_deezer_radio(env, monkeypatch: pytest.MonkeyPatch) -> None:
    import asyncio

    c = env["client"]
    await history(env["admin"])

    def gens(p, seed, seed_artist, seeds):
        async def fast_deezer():
            return [tr(8100 + i, f"Дизер {i}") for i in range(25)]

        async def slow_ytm():
            await asyncio.sleep(0.08)
            return [tr(9100 + i, f"ЮТМ {i}") for i in range(10)]

        return {"deezer_radio": fast_deezer, "ytm_radio": slow_ytm}

    monkeypatch.setattr("app.mixes.wave_sources.generators", gens)
    r = await c.post("/api/wave/start", json={"mode": "discover"})

    assert r.status_code == 200, r.text
    sid = r.json()["session_id"]
    pool_refs = set(wave_state._rt[sid].state.pool) | {t["ref"] for t in r.json()["tracks"]}
    assert any(ref.startswith("dz:91") for ref in pool_refs)


async def test_warm_initial_vectors_scores_top_candidates_and_survives_embedder_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from app.mixes import embedder
    from app.mixes.embedder import GeometryDiagnostics, GeometryProfile
    from app.mixes.taste_math import V2Profile

    embedded: list[str] = []
    calls = {"geo": 0}

    async def fake_preview(track):
        return f"https://preview.test/{track.id}.mp3"

    async def fake_geo(p, cands, extra):
        calls["geo"] += 1
        p.geometry = GeometryProfile(
            model="m", space_id="s", dim=4, facets=[], negatives=[], missing=[],
            diagnostics=GeometryDiagnostics(available=0, zero_residual=[], invalid=[]),
        )
        for c in cands:
            c.sim = 0.7 if (calls["geo"] >= 2 and c.track.ref == "dz:2") else None
        return {}

    class FakeEmbedder:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *exc):
            return None

        async def embed(self, items):
            embedded.extend(x["key"] for x in items)
            return len(items)

    monkeypatch.setattr(embedder, "configured", lambda: True)
    monkeypatch.setattr(embedder, "EmbedderClient", FakeEmbedder)
    monkeypatch.setattr("app.mixes.build.preview_for_embed", fake_preview)
    monkeypatch.setattr("app.mixes.wave_picking.geometry_scores", fake_geo)
    monkeypatch.setattr("app.mixes.wave_picking.INITIAL_EMBED_POLL_S", 0.0)

    p = V2Profile(user_id=1, now=NOW)
    st = state(cand(1, "A", score=1.0), cand(2, "B", score=2.0))
    st.taste_model = "v2"
    rt = wave_state.Runtime(user_id=1, mode="normal", state=st, profile=p)
    scored = await wave_picking.warm_initial_vectors(rt, top_n=2, timeout_s=0.5)
    assert scored == 1 and set(embedded) == {"dz:1", "dz:2"} and st.pool["dz:2"].sim == 0.7

    async def down_geo(p, cands, extra):
        raise embedder.EmbedderDown("down")

    monkeypatch.setattr("app.mixes.wave_picking.geometry_scores", down_geo)
    assert await wave_picking.warm_initial_vectors(rt, top_n=2, timeout_s=0.2) == 0
