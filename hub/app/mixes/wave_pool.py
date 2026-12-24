"""«Моя волна»: the pool of candidates — filled from the sources, refilled when it runs low."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Callable

from sqlalchemy.exc import SQLAlchemyError

from app.config import get_settings
from app.errors import EXTERNAL_ERRORS
from app.mixes import build, candidates, embedder, sources, taste_select, wave_sources
from app.mixes.taste import Profile, TasteTrack
from app.mixes.taste_math import V2Profile
from app.mixes.taste_select import enrich_selected
from app.mixes.wave_sources import refill_generators
from app.mixes.wave_state import EMBED_NEW, REFILL_SEEDS, SESSION_WEIGHTS, Runtime, State, _recording_keys, _save, fp_of

log = logging.getLogger(__name__)
RESERVE_POOL_TTL_S = 900.0
RESERVE_GATHER_MAX_S = 6.0
RESERVE_MAX_ROUNDS = 3
RESERVE_POOL_CAP = 600
_reserve_pools: dict[int, tuple[float, str | None, State]] = {}


def weights() -> dict[str, float]:
    return {**get_settings().cfg.mixes.weights, **SESSION_WEIGHTS}


async def absorb(rt: Runtime, results: list[build.GenResult]) -> int:
    """New candidates into the pool: one per song (a song already there adds the generator), library songs marked,
    the mix's filters, its score with the closeness to the taste by sound. Returns how many were added."""
    p = rt.profile
    assert p is not None
    st = rt.state
    for r in results:
        g = st.gens.setdefault(r.name, {"tracks": 0, "seconds": 0.0})
        g["tracks"] += len(r.tracks)
        g["seconds"] = round(g["seconds"] + r.seconds, 2)
        if r.error:
            g["error"], g["off"] = r.error, r.off
    merged = build.merge(results)
    by_fp = {fp_of(c): c for c in st.pool.values()}
    known = st.known_fps()
    fresh: dict[str, candidates.Cand] = {}
    for c in merged.values():
        fp = fp_of(c)
        if (have := by_fp.get(fp)) is not None:
            for g, pos in c.gens.items():
                have.gens[g] = min(have.gens.get(g, pos), pos)
            have.score = build.score(have, weights(), p)
        elif fp not in known and f"name:{fp}" not in st.offered:
            if not c.nd_song_id:
                known_t = p.find(ref=c.track.ref, nd_song_id=None, fp=None)
                if known_t is not None and known_t.nd_song_id:
                    c.nd_song_id = known_t.nd_song_id
            fresh[c.track.ref] = c
    if not fresh:
        return 0
    await build.link_library(fresh)
    cfg = get_settings().cfg.mixes
    kept = [c for c in fresh.values() if st.offered.isdisjoint(_recording_keys(c))
            and not (rt.blocked and rt.blocked(c)) and build.keep(c, p, cfg)]
    if not isinstance(p, V2Profile):
        await _sound(p, kept)
    for c in kept:
        c.score = build.score(c, weights(), p)
        st.pool[c.track.ref] = c
    return len(kept)


async def _sound(p: Profile, cands: list[candidates.Cand]) -> None:
    """`sim` of new candidates (the embedder); the previews of the best ones without a vector are embedded for the
    picks to come (nothing waits for them). The service down — no audio term."""
    if not cands or not embedder.configured():
        return
    try:
        async with embedder.EmbedderClient() as e:
            sim = await e.similarity([c.key for c in cands], p.vector_profile())
            for c in cands:
                c.sim = sim.scores.get(c.key)
            todo = sorted((c for c in cands if c.key in sim.missing and c.track.source == "dz"),
                          key=lambda c: -build.score(c, weights(), p))[:EMBED_NEW]
            urls = await asyncio.gather(*(build._preview(c.track) for c in todo))
            items = [{"key": c.key, "url": u} for c, u in zip(todo, urls, strict=True) if u]
            if items:
                await e.embed(items)
    except embedder.EmbedderDown as e:
        log.info("wave: embedder unavailable: %s", e)


async def gather(sid: str, rt: Runtime, gens: list[tuple[str, build.Gen]], enough: Callable[[], bool],
                 *, wait_s: float | None = None) -> None:
    """Runs the generators (a name may repeat: the session's radios); waits for them `wait_s` (default `wave_wait_s`,
    or until `enough`), absorbing each as it answers. Those still running then join the pool in the background. The
    caller holds the session's lock."""
    if not gens:
        return
    tasks = {asyncio.create_task(build.run_generators({n: f})) for n, f in gens}
    budget = get_settings().wave_wait_s if wait_s is None else wait_s
    deadline = time.monotonic() + budget
    pending = tasks
    while pending:
        done, pending = await asyncio.wait(pending, timeout=max(0.0, deadline - time.monotonic()),
                                           return_when=asyncio.FIRST_COMPLETED)
        if not done:
            break
        await absorb(rt, [r for t in done for r in t.result()])
        if enough():
            break
    for t in pending:
        late = asyncio.create_task(_late(sid, rt, t))
        rt.tasks.add(late)
        late.add_done_callback(rt.tasks.discard)


def attach_late(sid: str, rt: Runtime, task: asyncio.Task[list[build.GenResult]]) -> None:
    """Attach a background generator/tail task whose results join `rt.state.pool` under `rt.lock`."""
    late = asyncio.create_task(_late(sid, rt, task))
    rt.tasks.add(late)
    late.add_done_callback(rt.tasks.discard)


async def _late(sid: str, rt: Runtime, task: asyncio.Task) -> None:
    try:
        results = await task
        async with rt.lock:
            added = await absorb(rt, results)
            await (rt.save or _save)(sid, rt)
        log.info("wave %s: %s joined later (+%s)", sid, [r.name for r in results], added)
    except asyncio.CancelledError:
        task.cancel()
        raise
    except (*EXTERNAL_ERRORS, SQLAlchemyError, ValueError):
        log.exception("wave %s: a late source failed", sid)


def _refill(sid: str, rt: Runtime) -> None:
    """The pool runs low: the radios of the next seeds, in the background."""
    if rt.refilling or rt.profile is None:
        return
    v2 = isinstance(rt.profile, V2Profile)
    profile = rt.profile
    chosen = []
    if v2:
        pool = [t for t in profile.seeds(get_settings().cfg.mixes.seeds * 4) if t.key not in rt.state.seeds_used]
        if not pool:
            rt.state.seeds_used.clear()
            pool = profile.seeds(get_settings().cfg.mixes.seeds * 4)
        chosen = pool[:REFILL_SEEDS]
        rt.state.seeds_used.extend(t.key for t in chosen)
    gens = {} if v2 else refill_generators(rt.profile, rt.state)
    if not gens and not v2:
        return
    rt.refilling = True

    async def run() -> None:
        try:
            current = gens
            if v2:
                enriched = await enrich_selected(profile, chosen)
                all_gens = build.generators(profile, enriched) if enriched else {}
                current = {k: all_gens[k] for k in ("ytm_radio", "lastfm_similar") if k in all_gens}
            results = await build.run_generators(current)
            async with rt.lock:
                await absorb(rt, results)
                await (rt.save or _save)(sid, rt)
        except (*EXTERNAL_ERRORS, SQLAlchemyError, ValueError):
            log.exception("wave %s: refill failed", sid)
        finally:
            rt.refilling = False

    t = asyncio.create_task(run())
    rt.tasks.add(t)
    t.add_done_callback(rt.tasks.discard)


def eligible_for_reserve(st: State, profile: Profile, exclude: set[str]) -> int:
    """Count distinct non-excluded, non-disliked candidates currently available across `st.out` and `st.pool`."""
    seen: set[str] = set()
    for pool in (st.out, st.pool):
        for ref, cand in pool.items():
            if ref in seen or ref in exclude or not exclude.isdisjoint(_recording_keys(cand)):
                continue
            t = cand.track
            fp = fp_of(cand)
            if fp in st.heard or fp in st.offered or profile.disliked(
                ref=t.ref if t.source in ("dz", "file") else None,
                nd_song_id=cand.nd_song_id,
                artist=t.artist,
                artist_ref=t.artist_ref,
                artists=t.artists,
                artist_refs=t.artist_refs,
            ):
                continue
            seen.add(ref)
    return len(seen)


async def top_up_reserve_state(
    user_id: int,
    session_id: str | None,
    mode: str,
    base: State | None,
    profile: Profile,
    exclude: set[str],
    limit: int,
) -> State:
    """Bootstrap a cold personal wave pool or expand an existing session's pool in memory for large offline reserves
    without mutating the persisted `WaveSession` queue/history."""
    if profile.empty:
        return State(taste_model="v2" if isinstance(profile, V2Profile) else "v1")
    now = time.monotonic()
    cached = _reserve_pools.get(user_id)
    if cached is not None and cached[0] > now and cached[1] == session_id:
        st = State.load(cached[2].dump())
        if base is not None:
            st.heard.update(base.heard)
            st.offered.update(base.offered)
            for ref, cand in base.pool.items():
                st.pool.setdefault(ref, cand)
            for ref, cand in base.out.items():
                st.out.setdefault(ref, cand)
    elif base is not None:
        st = State.load(base.dump())
    else:
        st = State(taste_model="v2" if isinstance(profile, V2Profile) else "v1")

    cfg = get_settings().cfg.mixes
    rt = Runtime(user_id=user_id, mode=mode, state=st, profile=profile, download_finished=False)

    for _ in range(RESERVE_MAX_ROUNDS):
        if eligible_for_reserve(st, profile, exclude) >= limit:
            break

        seeds: list[TasteTrack] = []
        if not st.seeds_used:
            if isinstance(profile, V2Profile):
                seeds = await taste_select.seeds(profile, cfg.seeds)
            else:
                seeds = profile.seeds(cfg.seeds) or await taste_select.cold_seeds(profile, cfg.seeds)
            if not seeds:
                break
            st.seeds_used = [t.key for t in seeds]
        else:
            step = max(REFILL_SEEDS, 5)
            pool_seeds = [t for t in profile.seeds(cfg.seeds * 8) if t.key not in st.seeds_used]
            if not pool_seeds:
                st.seeds_used.clear()
                pool_seeds = profile.seeds(cfg.seeds * 8)
            chosen = pool_seeds[:step]
            if not chosen:
                break
            st.seeds_used.extend(t.key for t in chosen)
            seeds = await enrich_selected(profile, chosen) if isinstance(profile, V2Profile) else chosen
            if not seeds:
                break

        # Do not set `tail_hook`: offline reserve batches want all hits resolved in one pass rather than deferred tails.
        gens = wave_sources.generators(profile, None, None, seeds)
        if "lastfm_similar" in gens and not await sources.lastfm_configured():
            gens.pop("lastfm_similar", None)
        if "yandex_wave" in gens:
            yw_enabled = cfg.yandex_wave_enabled and cfg.weights.get("yandex_wave", 0.35) > 0
            if not yw_enabled or not await build.yandex_token(user_id):
                gens.pop("yandex_wave", None)
        if not gens:
            break

        before = len(st.pool)
        wait_s = min(get_settings().wave_wait_s, RESERVE_GATHER_MAX_S)
        tasks = [asyncio.create_task(build.run_generators({n: f})) for n, f in gens.items()]
        done, pending = await asyncio.wait(tasks, timeout=wait_s)
        for p in pending:
            p.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        batch_results: list[build.GenResult] = []
        for task in done:
            exc = task.exception()
            if exc is None:
                batch_results.extend(task.result())
            else:
                log.warning("wave reserve generator failed: %r", exc)
        if batch_results:
            await absorb(rt, batch_results)
        if len(st.pool) <= before:
            break

    now_end = time.monotonic()
    for uid in [k for k, v in _reserve_pools.items() if v[0] <= now_end]:
        _reserve_pools.pop(uid, None)
    if len(st.pool) > RESERVE_POOL_CAP:
        top = sorted(st.pool.items(), key=lambda item: item[1].score, reverse=True)[:RESERVE_POOL_CAP]
        st.pool = dict(top)
    _reserve_pools[user_id] = (now_end + RESERVE_POOL_TTL_S, session_id, State.load(st.dump()))
    return st
