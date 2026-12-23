"""Building a «Микс дня»: generators → filters → score → 50 songs (+ reserve) → order → name.

- Generators give ranked lists of catalog tracks: «Любимое» (`favorites`), «Тайник» (`stash`), «Похожее»
  (`ytm_radio`, `lastfm_similar`, `deezer_radio`), «Незнакомое» (`yandex_similar`, `similar_artists`), «Новинки»
  (`new_releases`), «Моя волна» Яндекса (`yandex_wave`). A generator that fails is left out (its error goes to the
  mix's stats); the mix is made of the others.
- Familiar — the track is in the user's history, or its artist was listened to more than 5 times; new — neither
  (the «Незнакомое» rule of Yandex). Familiar songs heard in the last 3 days are left out.
- Score: Σ weight / log2(position + 2) over the generators that gave it, + 1.5·sim (the embedder: closeness to the
  taste by sound), + 0.2·popularity (Deezer rank, log); a picked artist's next song is worth less.
- Mode shares (familiar / new): normal 40/60, favorites 80/20, discover 10/90; ≤ 2 songs of an artist; order —
  a strong familiar song first, then the shares interleaved, the next song the closest by sound of a few best ones,
  never the same artist twice in a row.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import time
from collections.abc import Awaitable, Callable, Sequence
from copy import deepcopy
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from sqlalchemy import select

from app import integrations
from app.catalog import lookup
from app.catalog.cache import cached
from app.catalog.models import CATALOGS, CatalogNotFound, CatalogTrack, split_ref
from app.config import get_settings
from app.db import session_scope
from app.errors import EXTERNAL_ERRORS
from app.library import artists, versions
from app.library.owned import annotate_tracks
from app.matching.normalize import fingerprint, split_version, version_kind
from app.mixes import embedder, sources
from app.mixes.build_order import (
    MODES,
    POP_WEIGHT,
    SIM_WEIGHT,
    _cos,
    known_of,
    order,
    popularity,
    score,
    score_parts,
    select_songs,
)
from app.mixes.candidates import Cand
from app.mixes.naming import name_mix
from app.mixes.resolve import resolve_hits
from app.mixes.sources import interleave
from app.mixes.taste import Profile, TasteTrack, artist_key
from app.mixes.taste_math import V2Profile, facet_names
from app.mixes.taste_select import cold_seeds, geometry_scores, prepare
from app.mixes.taste_select import seeds as select_seeds
from app.models.base import utcnow
from app.models.library import TrackFile
from app.services import svc

log = logging.getLogger(__name__)

MODE_TITLES = {"normal": "Обычный", "favorites": "Любимое", "discover": "Незнакомое", "popular": "Популярное"}
GENERATOR_TITLES = {
    "favorites": "Любимое", "stash": "Тайник", "ytm_radio": "Похожее: радио YouTube Music",
    "lastfm_similar": "Похожее: Last.fm", "deezer_radio": "Похожее: радио Deezer",
    "yandex_similar": "Незнакомое: похожие Яндекса", "similar_artists": "Незнакомое: похожие исполнители",
    "new_releases": "Новинки", "yandex_wave": "Моя волна Яндекса", "listenbrainz": "ListenBrainz: Weekly Exploration",
    "library_audio_nn": "Из вашей библиотеки по звучанию",
}
BANNED_VERSIONS = {"karaoke", "instrumental", "cover", "slowed", "sped up", "8d", "bass boosted", "remix", "live"}
REJECT_REASONS = ("disliked", "version", "duration", "recent", "negative_score")  # `keep_reason`
UNFAMILIAR_MAX_LISTENS = 5
RECENT_DAYS = 3
FAVORITE_REST_DAYS = 7
STASH_REST_DAYS = 60
PREVIEW_SOURCES = ("dz", "am", "sp", "ym")
EMBED_CANDIDATES = 300  # candidates sent to the embedder (best by score without sound)


@dataclass
class GenResult:
    name: str
    tracks: list[CatalogTrack] = field(default_factory=list)
    error: str | None = None
    off: bool = False  # not configured / not available (no key, no token)
    seconds: float = 0.0


@dataclass
class Built:
    active: list[Cand]
    reserve: list[Cand]
    title: str
    description: str
    stats: dict[str, Any]


Gen = Callable[[], Awaitable[list[CatalogTrack]]]


class Off(Exception):
    """The generator is not available (no Last.fm key, no Yandex token)."""


# --- generators -----------------------------------------------------------------------------------------------


def taste_track(t: TasteTrack) -> CatalogTrack | None:
    if t.track is not None:
        return t.track
    if t.ref and t.ref.partition(":")[0] in CATALOGS and t.artist:
        source, ident = split_ref(t.ref)
        return CatalogTrack(ref=t.ref, source=source, id=ident, title=t.title, artist=t.artist,
                            artists=[t.artist], duration_s=t.duration_s)
    if t.nd_song_id and t.artist:
        return CatalogTrack(ref=f"nd:{t.nd_song_id}", source="nd", id=t.nd_song_id, title=t.title, artist=t.artist,
                            artists=[t.artist], duration_s=t.duration_s)
    return None


def _stable(key: str, salt: str) -> str:
    return hashlib.sha1(f"{salt}|{key}".encode()).hexdigest()


def favorites(p: Profile) -> list[CatalogTrack]:
    """The best of the profile, not heard for a week."""
    rest = p.now - timedelta(days=FAVORITE_REST_DAYS)
    best = sorted((t for t in p.tracks.values() if t.score > 0 and
                   (not isinstance(p, V2Profile) or t.familiar) and
                   ((t.last_heard if isinstance(p, V2Profile) else t.last_played) is None or
                    (t.last_heard if isinstance(p, V2Profile) else t.last_played) < rest)),
                  key=lambda t: -t.score)
    return [x for t in best if (x := taste_track(t)) is not None]


def stash(p: Profile) -> list[CatalogTrack]:
    """Own ♥ and downloads not heard for 60 days or never, in an order of the day."""
    rest = p.now - timedelta(days=STASH_REST_DAYS)
    if isinstance(p, V2Profile):
        day = p.now.replace(tzinfo=UTC).astimezone(ZoneInfo(p.timezone)).date().isoformat()
    else:
        day = p.now.date().isoformat()
    pool = [t for t in p.tracks.values()
            if (t.liked or t.downloaded or (isinstance(p, V2Profile) and t.album_liked)) and
            (isinstance(p, V2Profile) or t.score >= 0) and
            ((t.last_heard if isinstance(p, V2Profile) else t.last_played) is None or
             (t.last_heard if isinstance(p, V2Profile) else t.last_played) < rest)]
    pool.sort(key=lambda t: _stable(t.key, day))
    return [x for t in pool if (x := taste_track(t)) is not None]


async def _by_seeds(seeds: list[TasteTrack], fetch: Callable[[TasteTrack], Awaitable[list[sources.Hit]]],
                    source: str) -> list[CatalogTrack]:
    """A source asked by every seed; the lists interleaved (each seed's first, then its second...)."""
    lists = await asyncio.gather(*(fetch(t) for t in seeds), return_exceptions=True)
    errors = [x for x in lists if isinstance(x, BaseException)]
    ok = [x for x in lists if not isinstance(x, BaseException)]
    if errors and not ok:
        raise errors[0]
    resolved = await resolve_hits(source, interleave(ok))
    return [t for t in resolved if t is not None]


async def artist_ref(p: Profile, key: str) -> str | None:
    """A Hub or catalog reference for an artist in the user's profile."""
    if isinstance(p, V2Profile):
        for state in p.favorite_states.values():
            data = state.data or {}
            if state.liked and state.target_type == "artist" and artist_key(data.get("name")) == key and state.ref:
                return state.ref
            if state.liked and state.target_type == "album" and artist_key(data.get("artist")) == key and data.get("artist_ref"):
                return data["artist_ref"]
    for t in p.tracks.values():
        if t.track is not None and t.track.artist_ref and artist_key(t.track.artist) == key:
            return t.track.artist_ref
    for a in p.picked_artists:
        if artist_key(a.get("name")) == key and a.get("ref"):
            return a["ref"]
    return await artist_by_name(p.artist_names.get(key) or key)


async def artist_by_name(name: str) -> str | None:
    if not name:
        return None

    async def produce() -> str | None:
        found = await lookup.search(name, kinds=("artist",), limit=5)
        match = lookup.named_artist(name, found.artists)
        return match.ref if match else None

    ref = await cached(f"artist:lookup:{artist_key(name)}", sources.TTL_S, produce)
    if ref and not lookup.source_available(ref):
        return await produce()
    return ref


async def _artist_refs(p: Profile, n: int, source: str | None = None) -> list[str]:
    keys = p.top_artists(n) or [artist_key(a.get("name")) for a in p.picked_artists][:n]
    refs = await asyncio.gather(*(artist_ref(p, k) for k in keys), return_exceptions=True)
    async with session_scope() as s:
        records = [(await artists.whole(s, ref))[0] for ref in refs if isinstance(ref, str)]
    return lookup.preferred_refs(ref for group in records for ref in group
                                 if source is None or ref.startswith(source + ":"))


async def deezer_radio(p: Profile) -> list[CatalogTrack]:
    if svc.deezer is None:
        raise Off("Deezer")
    refs = await _artist_refs(p, 3, "dz")
    lists = await asyncio.gather(*(svc.deezer.get_artist_radio(split_ref(r)[1]) for r in refs))
    return interleave(list(lists))


CATALOG_PARALLEL = 4


async def _map_limited[T, R](
    items: Sequence[T], fn: Callable[[T], Awaitable[R]], *, limit: int = CATALOG_PARALLEL
) -> list[R]:
    sem = asyncio.Semaphore(limit)

    async def one(item: T) -> R:
        async with sem:
            return await fn(item)

    return list(await asyncio.gather(*(one(x) for x in items)))


async def _map_limited_safe[T, R](
    items: Sequence[T], fn: Callable[[T], Awaitable[R]], *, limit: int = CATALOG_PARALLEL
) -> list[R | BaseException]:
    sem = asyncio.Semaphore(limit)

    async def one(item: T) -> R:
        async with sem:
            return await fn(item)

    return list(await asyncio.gather(*(one(x) for x in items), return_exceptions=True))


async def similar_artists(p: Profile) -> list[CatalogTrack]:
    """Top tracks of artists similar to the favourite ones that the user has not listened to."""
    refs = await _artist_refs(p, 3)
    related = []
    for ref in refs:
        source, ident = split_ref(ref)
        if source == "dz" and svc.deezer is not None:
            related.append(svc.deezer.get_artist_related(ident))
        elif source == "ym" and svc.yandex is not None:
            related.append(svc.yandex.similar(ident))
    shelves = await asyncio.gather(*related, return_exceptions=True)
    names = [a.name for a in interleave([shelf for shelf in shelves if isinstance(shelf, list)])]
    top = [p.artist_names.get(k, k) for k in p.top_artists(3)]
    near_lists: list[list[tuple[str, float]]] = []
    if await sources.lastfm_configured():
        try:
            near_lists = list(await asyncio.gather(*(sources.lastfm_near_artists(a) for a in top)))
        except sources.SourceDown as e:
            log.info("mix: last.fm similar artists: %s", e)
    if not any(near_lists) and top:
        best_title: dict[str, tuple[float, str]] = {}
        for t in p.tracks.values():
            if t.artist and t.title:
                ak = artist_key(t.artist)
                prev = best_title.get(ak)
                if prev is None or t.score > prev[0]:
                    best_title[ak] = (t.score, t.title)
        try:
            near_lists = list(await asyncio.gather(*(
                sources.listenbrainz_near_artists(a, title=best_title[ak][1])
                if (ak := artist_key(a)) in best_title
                else sources.listenbrainz_near_artists(a)
                for a in top
            )))
        except sources.SourceDown as e:
            log.info("mix: listenbrainz similar artists: %s", e)
    if near_lists:
        best_near: dict[str, tuple[str, float]] = {}
        for rows in near_lists:
            for n, m in rows:
                k = artist_key(n)
                if k and (k not in best_near or m > best_near[k][1]):
                    best_near[k] = (n, m)
        strong = [n for n, m in sorted(best_near.values(), key=lambda x: -x[1]) if m >= 0.1]
        near_names = strong if len(strong) >= 5 else [n for n, _ in sorted(best_near.values(), key=lambda x: -x[1])]
        names = interleave([names, near_names])
    picked: list[str] = []
    seen: set[str] = set()
    for name in names:
        k = artist_key(name)
        if k in seen or k in p.artists or p.artist_listens.get(k):
            continue
        seen.add(k)
        picked.append(name)
        if len(picked) >= 15:
            break
    found = await _map_limited_safe(picked, artist_by_name)
    pages = await _map_limited([ref for ref in found if isinstance(ref, str)], lambda ref: lookup.artist_page([ref]))
    return interleave([page.top_tracks[:3] for page in pages if page])


async def new_releases(p: Profile) -> list[CatalogTrack]:
    """Releases of the favourite artists of the last 30 days."""
    since = (p.now - timedelta(days=30)).date()
    refs = await _artist_refs(p, 10)
    pages = await _map_limited(refs, lambda ref: lookup.artist_page([ref]))
    fresh = sorted((album for page in pages if page for album in page.albums
                    if album.release_date and album.release_date >= since), key=lambda a: a.release_date, reverse=True)
    albums = await _map_limited_safe(fresh[:10], lambda a: svc.album(a.ref))
    return interleave([list(a.tracks or [])[:3] for a in albums if not isinstance(a, BaseException)])


async def yandex_token(user_id: int) -> str | None:
    """Personal recommendations use only the owner's connection."""

    async with session_scope() as s:
        row = await integrations.latest_owned(s, user_id, "yandex")
        return await integrations.credential(s, row.id) if row and row.state != "reauth" else None


async def yandex_wave(p: Profile) -> list[CatalogTrack]:
    cfg = get_settings().cfg.mixes
    if not cfg.yandex_wave_enabled or cfg.weights.get("yandex_wave", 0.35) <= 0:
        raise Off("Моя волна Яндекса выключена")
    token = await yandex_token(p.user_id)
    if not token:
        raise Off("нет токена Яндекса")
    hits = await sources.yandex_wave(token)
    return [t for t in await resolve_hits("yandex", hits) if t is not None]


def _is_lastfm_pro_refusal(exc: sources.SourceDown) -> bool:
    msg = str(exc).lower()
    return "pro required" in msg or "(33)" in msg or "403" in msg


async def _lastfm_similar_fallback(p: Profile, seeds: list[TasteTrack]) -> list[CatalogTrack]:
    """Free Last.fm fallback when `track.getSimilar` returns 403 Pro Required: top tracks of nearest artists."""
    seed_artists = list(dict.fromkeys(t.artist for t in seeds if t.artist))[:4]
    if not seed_artists:
        return []
    seed_keys = {artist_key(a) for a in seed_artists}
    results = await asyncio.gather(
        *(sources.lastfm_near_artists(a, limit=8) for a in seed_artists),
        return_exceptions=True,
    )
    errors = [x for x in results if isinstance(x, BaseException)]
    ok = [x for x in results if isinstance(x, list)]
    if errors and not ok:
        raise errors[0]
    best_match: dict[str, tuple[str, float]] = {}
    for rows in ok:
        for name, match in rows:
            k = artist_key(name)
            if not k or k in seed_keys or k in p.disliked_artists:
                continue
            prev = best_match.get(k)
            if prev is None or match > prev[1]:
                best_match[k] = (name, match)
    picked = [name for name, _ in sorted(best_match.values(), key=lambda x: -x[1])[:10]]
    found = await _map_limited_safe(picked, artist_by_name)
    pages = await _map_limited_safe([ref for ref in found if isinstance(ref, str)], lambda ref: lookup.artist_page([ref]))
    return interleave([page.top_tracks[:3] for page in pages if page is not None and not isinstance(page, BaseException)])


def generators(p: Profile, seeds: list[TasteTrack]) -> dict[str, Gen]:
    async def lastfm() -> list[CatalogTrack]:
        if not await sources.lastfm_configured():
            raise Off("Last.fm не подключён")
        try:
            return await _by_seeds(seeds, lambda t: sources.lastfm_similar_tracks(t.artist, t.title, limit=30), "lastfm")
        except sources.SourceDown as e:
            if not _is_lastfm_pro_refusal(e):
                raise
            log.info("mix: last.fm track.getSimilar unavailable (%s); falling back to artist.getSimilar", e)
            return await _lastfm_similar_fallback(p, seeds)

    async def const(x: list[CatalogTrack]) -> list[CatalogTrack]:
        return x

    return {
        "favorites": lambda: const(favorites(p)),
        "stash": lambda: const(stash(p)),
        "ytm_radio": lambda: _by_seeds(seeds, lambda t: sources.ytm_radio(t.artist, t.title), "ytm"),
        "lastfm_similar": lastfm,
        "deezer_radio": lambda: deezer_radio(p),
        "yandex_similar": lambda: _by_seeds(seeds, lambda t: sources.yandex_similar(t.artist, t.title, t.duration_s),
                                            "yandex"),
        "similar_artists": lambda: similar_artists(p),
        "new_releases": lambda: new_releases(p),
        "yandex_wave": lambda: yandex_wave(p),
    }


async def run_generators(gens: dict[str, Gen]) -> list[GenResult]:
    async def one(name: str, fn: Gen) -> GenResult:
        t0 = time.monotonic()
        try:
            out = GenResult(name, tracks=await fn())
        except Off as e:
            out = GenResult(name, error=str(e), off=True)
        except Exception as e:
            log.warning("mix generator %s failed: %r", name, e)
            out = GenResult(name, error=repr(e)[:300])
        out.seconds = round(time.monotonic() - t0, 2)
        return out

    return list(await asyncio.gather(*(one(n, f) for n, f in gens.items())))


# --- candidates ---------------------------------------------------------------------------------------------------


def merge(results: list[GenResult]) -> dict[str, Cand]:
    """One candidate per song (the same song from several generators adds up)."""
    out: dict[str, Cand] = {}
    by_fp: dict[str, str] = {}
    for r in results:
        for pos, t in enumerate(r.tracks):
            fp = fingerprint(t.artist, t.title)
            key = by_fp.get(fp) or t.ref
            c = out.get(key)
            if c is None:
                c = out[key] = Cand(track=t)
                by_fp[fp] = key
            elif c.track.source == "nd" and t.source in CATALOGS:
                c.track = t  # the catalog record is the better one
            c.gens[r.name] = min(c.gens.get(r.name, pos), pos)
    return out


async def link_library(cands: dict[str, Cand]) -> None:
    """Which candidates the library has (its Navidrome song): those need no download."""

    async with session_scope() as s:
        # Resolve `nd:` refs and verify pre-filled `nd_song_id` values in one fast batch before calling `annotate_tracks`.
        need_nd: dict[str, list[Cand]] = {}
        for c in cands.values():
            if c.track.ref.startswith("nd:") and not (c.nd_song_id and c.library_track_id):
                need_nd.setdefault(c.track.id, []).append(c)
            elif c.nd_song_id and not c.library_track_id:
                need_nd.setdefault(c.nd_song_id, []).append(c)
        if need_nd:
            verified: set[str] = set()
            for tid, song in (await s.execute(
                select(TrackFile.track_id, TrackFile.nd_song_id)
                .where(TrackFile.main, TrackFile.nd_song_id.in_(list(need_nd)))
            )).all():
                if song:
                    verified.add(song)
                    for c in need_nd[song]:
                        c.nd_song_id, c.library_track_id = song, tid
            for song, items in need_nd.items():
                if song not in verified:
                    for c in items:
                        if not c.track.ref.startswith("nd:"):
                            c.nd_song_id = None
        tracks = [c for c in cands.values()
                  if (c.track.source in CATALOGS or c.track.ref.startswith("lib:"))
                  and not (c.nd_song_id and c.library_track_id)]
        if tracks:
            for c, o in zip(tracks, await annotate_tracks(s, [c.track for c in tracks]), strict=True):
                if o.owned and o.nd_song_id:
                    c.nd_song_id, c.library_track_id = o.nd_song_id, o.library_track_id
        # a song goes into what plays by itself once: of its versions (app/library/versions.py) the preferred one
        # where it is among the candidates, else the first of them
        keys = list(cands)
        kept = {id(c) for c in await versions.once(s, [cands[k] for k in keys])}
        for k in keys:
            if id(cands[k]) not in kept:
                del cands[k]


def keep_reason(c: Cand, p: Profile, cfg) -> str | None:
    """Return the first rejection reason, or None when kept; sets `familiar`."""
    t = c.track
    ref = t.ref if t.source in CATALOGS else None
    if p.disliked(ref=ref, nd_song_id=c.nd_song_id, artist=t.artist, artist_ref=t.artist_ref, artists=t.artists,
                  artist_refs=t.artist_refs):
        return "disliked"
    if version_kind(split_version(t.title)[1]) in BANNED_VERSIONS:
        return "version"
    if t.duration_s and not cfg.min_duration_s <= t.duration_s <= cfg.max_duration_s:
        return "duration"
    known = p.find(ref=ref, nd_song_id=c.nd_song_id, fp=fingerprint(t.artist, t.title))
    if isinstance(p, V2Profile):
        c.familiar = bool(known and known.familiar) or p.artist_listens.get(c.artist, 0) > UNFAMILIAR_MAX_LISTENS
        if known and known.familiar and known.last_heard and known.last_heard >= p.now - timedelta(days=RECENT_DAYS):
            return "recent"
        return None
    if known is not None:
        if known.score < 0:
            return "negative_score"
        if known.last_played and known.last_played >= p.now - timedelta(days=RECENT_DAYS):
            return "recent"
        c.familiar = True
        return None
    c.familiar = p.artist_listens.get(c.artist, 0) > UNFAMILIAR_MAX_LISTENS
    return None


def keep(c: Cand, p: Profile, cfg) -> bool:
    """Filters; sets `familiar`."""
    return keep_reason(c, p, cfg) is None


# --- the audio term ----------------------------------------------------------------------------------------------


async def library_items() -> list[dict[str, str]]:
    async with session_scope() as s:
        rows = (await s.execute(
            select(TrackFile.nd_song_id, TrackFile.path)
            .where(TrackFile.main, TrackFile.nd_song_id.is_not(None))
        )).all()
    return [{"key": embedder.song_key(song), "path": path} for song, path in rows if song and path]


async def _preview(c: CatalogTrack) -> str | None:
    if c.source != "dz" or svc.deezer is None:
        return None
    try:
        return await svc.deezer.preview_url(c.id)
    except (CatalogNotFound, *EXTERNAL_ERRORS):
        return None


async def _preview_fallback(c: CatalogTrack) -> str | None:
    """Resolve a 30s preview URL for non-Deezer tracks or after Deezer fails to return one."""
    if c.preview_url and c.preview_url.startswith(("http://", "https://")) and "dzcdn.net" not in c.preview_url:
        return c.preview_url
    if c.source == "am" and svc.apple is not None:
        try:
            t = await svc.apple.get_track(c.id)
            if t and t.preview_url:
                return t.preview_url
        except (CatalogNotFound, *EXTERNAL_ERRORS) as e:
            log.debug("mixes: apple preview lookup (%s) failed: %r", c.ref, e)
    if c.isrc and svc.deezer is not None and c.source != "dz":
        try:
            t = await svc.deezer.get_track_by_isrc(c.isrc)
            if t and t.preview_url:
                return t.preview_url
        except (CatalogNotFound, *EXTERNAL_ERRORS) as e:
            log.debug("mixes: deezer isrc preview lookup (%s) failed: %r", c.ref, e)
    if svc.apple is not None and c.artist and c.title:
        try:
            target_fp = fingerprint(c.artist, c.title)
            for t in await svc.apple.search_tracks(c.artist, c.title, limit=5):
                if t.preview_url and fingerprint(t.artist, t.title) == target_fp:
                    return t.preview_url
        except (CatalogNotFound, *EXTERNAL_ERRORS) as e:
            log.debug("mixes: apple search preview lookup (%s) failed: %r", c.ref, e)
    return None


async def preview_for_embed(c: CatalogTrack) -> str | None:
    """Primary Deezer preview lookup, falling back to Apple Music / catalog preview URL when missing."""
    if c.source == "dz":
        url = await _preview(c)
        if url:
            return url
    return await _preview_fallback(c)


async def sound(p: Profile, cands: list[Cand], stats: dict[str, Any]) -> dict[str, list[float]]:
    """`sim` of the candidates (the embedder: closeness to the taste by sound). New candidates and catalog songs of
    the profile are embedded from their Deezer previews first; the build waits for them `mix_embed_wait_s`.
    Returns the vectors of the candidates (for the order). The service down — no audio term."""
    if isinstance(p, V2Profile):
        return await _sound_v2(p, cands, stats)
    if not embedder.configured():
        stats["embedder"] = "off"
        return {}
    st = get_settings()
    t0 = time.monotonic()
    profile = p.vector_profile()
    try:
        async with embedder.EmbedderClient() as e:
            await e.embed(await library_items())
            keys = [c.key for c in cands]
            sim = await e.similarity(keys, profile)
            need = [k for k in profile if k in sim.missing and not k.startswith("nd:")]
            todo = [c for c in cands if c.key in sim.missing and c.track.source == "dz"]
            by_key = {t.key: t for t in p.tracks.values()}
            urls = await asyncio.gather(*(_preview(c.track) for c in todo),
                                        *(_preview(by_key[k].track) if by_key[k].track else _none() for k in need))
            items = [{"key": c.key, "url": u} for c, u in zip(todo, urls[:len(todo)], strict=True) if u]
            items += [{"key": k, "url": u} for k, u in zip(need, urls[len(todo):], strict=True) if u]
            if items:
                await e.embed(items)
                waiting = {x["key"] for x in items}
                deadline = time.monotonic() + st.mix_embed_wait_s
                while waiting & sim.missing and time.monotonic() < deadline:
                    await asyncio.sleep(st.mix_poll_s)
                    sim = await e.similarity(keys, profile)
            for c in cands:
                c.sim = sim.scores.get(c.key)
            vectors = await e.vectors(keys)
    except embedder.EmbedderDown as e:
        log.warning("mix: embedder unavailable, no audio term: %s", e)
        stats["embedder"] = f"down: {e}"[:300]
        return {}
    stats["embedder"] = {"scored": sum(c.sim is not None for c in cands), "embedded": len(items),
                         "seconds": round(time.monotonic() - t0, 1)}
    return vectors


async def _sound_v2(p: V2Profile, cands: list[Cand], stats: dict[str, Any]) -> dict[str, list[float]]:
    if embedder.configured():
        try:
            async with embedder.EmbedderClient() as client:
                await client.embed(await library_items())
        except embedder.EmbedderDown as e:
            log.debug("mixes: embedder unavailable during library embed: %r", e)
    vectors = await geometry_scores(p, cands)
    todo = [c for c in cands if c.sim is None and not c.nd_song_id and c.track.source in PREVIEW_SOURCES]
    urls = await asyncio.gather(*(preview_for_embed(c.track) for c in todo)) if p.geometry else []
    items = [{"key": c.key, "url": url} for c, url in zip(todo, urls, strict=False) if url]
    if items:
        try:
            async with embedder.EmbedderClient() as client:
                await client.embed(items)
            settings = get_settings()
            deadline = time.monotonic() + settings.mix_embed_wait_s
            while time.monotonic() < deadline:
                await asyncio.sleep(settings.mix_poll_s)
                vectors = await geometry_scores(p, cands)
                if all(c.sim is not None for c in todo):
                    break
        except embedder.EmbedderDown as e:
            log.debug("mixes: embedder unavailable during candidate embed: %r", e)
    stats["embedder"] = {"space_id": p.geometry.space_id, "model": p.geometry.model} if p.geometry else "down/off"
    stats["facets"], stats["maturity"] = facet_names(p), p.maturity
    return vectors


async def _none() -> None:
    return None


# --- all together -------------------------------------------------------------------------------------------------


def local_now(now: datetime | None = None) -> datetime:
    """Users' local time (`Settings.timezone`), naive."""
    utc = (now or utcnow()).replace(tzinfo=UTC)
    try:
        return utc.astimezone(ZoneInfo(get_settings().timezone)).replace(tzinfo=None)
    except (KeyError, ValueError):  # no tz database (Windows without tzdata): the machine's own zone
        return utc.astimezone().replace(tzinfo=None)


async def build(p: Profile, mode: str, gens: dict[str, Gen] | None = None,
                shadow_pool: list[Cand] | None = None) -> Built:
    cfg = get_settings().cfg.mixes
    t0 = time.monotonic()
    stats: dict[str, Any] = {"mode": mode, "taste_model": "v2" if isinstance(p, V2Profile) else "v1"}
    if isinstance(p, V2Profile):
        await prepare(p)
        seeds = await select_seeds(p, cfg.seeds)
    else:
        seeds = p.seeds(cfg.seeds) or await cold_seeds(p, cfg.seeds)
    stats["seeds"] = [f"{t.artist} — {t.title}" for t in seeds]
    stats["seed_keys"] = [t.key for t in seeds]
    results = await run_generators(gens if gens is not None else generators(p, seeds))
    cands = merge(results)
    await link_library(cands)
    if shadow_pool is not None:
        try:
            shadow_pool.extend(deepcopy(list(cands.values())[:500]))
        except Exception:
            shadow_pool.append(None)  # comparison reports failure without affecting the build
    rejected = dict.fromkeys(REJECT_REASONS, 0)
    kept = []
    for c in cands.values():
        if (reason := keep_reason(c, p, cfg)) is None:
            kept.append(c)
        else:
            rejected[reason] = rejected.get(reason, 0) + 1
    stats["rejected"] = rejected
    for c in kept:
        c.score = score(c, cfg.weights, p)
    kept.sort(key=lambda c: -c.score)
    vectors = await sound(p, kept[:EMBED_CANDIDATES], stats)
    for c in kept:
        c.score = score(c, cfg.weights, p)
    active, reserve = select_songs(
        kept, mode, cfg.size, cfg.reserve, cfg.max_per_artist,
        geometry_active=isinstance(p, V2Profile) and p.geometry is not None,
    )
    active = order(active, vectors)
    for c in active + reserve:
        c.parts, c.known = score_parts(c, cfg.weights, p), known_of(c, p)
    used: dict[str, int] = {}
    for c in active:
        used[c.generator] = used.get(c.generator, 0) + 1
    stats["generators"] = {r.name: {"tracks": len(r.tracks), "used": used.get(r.name, 0), "seconds": r.seconds,
                                    **({"error": r.error} if r.error else {}), **({"off": True} if r.off else {})}
                           for r in results}
    stats["candidates"], stats["kept"] = len(cands), len(kept)
    stats["familiar"] = sum(c.familiar for c in active)
    title, description = await name_mix(p.user_id, active, local_now(p.now), stats)
    stats["build_seconds"] = round(time.monotonic() - t0, 1)
    return Built(active=active, reserve=reserve, title=title, description=description, stats=stats)


__all__ = [
    "GENERATOR_TITLES",
    "MODES",
    "MODE_TITLES",
    "POP_WEIGHT",
    "SIM_WEIGHT",
    "Built",
    "Cand",
    "GenResult",
    "_cos",
    "build",
    "known_of",
    "local_now",
    "order",
    "popularity",
    "score",
    "score_parts",
    "select_songs",
]
