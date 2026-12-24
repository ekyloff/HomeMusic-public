"""What listening keeps while the Hub runs: the picks in memory, the jobs under way, the server copies by ref,
the client the audio is proxied with, and the limits all of it keeps to."""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Coroutine
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Literal

import httpx
from sqlalchemy import select

from app.catalog.cache import cache_set_many
from app.db import session_scope
from app.errors import EXTERNAL_ERRORS, ExternalError
from app.library.tracks import by_ref
from app.listen_picks import pick_key
from app.models.library import TrackFile
from app.net import Priority, make_client, priority_context
from app.providers.base import FILE_REF, Candidate, StreamSource, TrackQuery, file_ref
from app.services import svc

log = logging.getLogger(__name__)


MEM_TTL_S = 3 * 3600  # a pick in memory (with the upstream link it opened), since its last use


MEM_MAX = 2000


KEEP_S = 30 * 86400  # a remembered pick


# Fewer search results than a download's 15 (when its API fails, YouTube Music looks up each one) and no track pages
SEARCH_LIMIT = 4




_PLAYABLE_TYPES = ("audio/", "video/")  # googlevideo may label audio-only formats video/*


LOCAL_DIR = "listen"  # under staging: server copies, and copies of files of sources without plain HTTP audio


FIRST_AUDIO_S = 15


SOURCE_BACKOFF_S = 90


Kind = Literal["full", "library"]


class ListenError(ExternalError):
    """Nothing to play; `status` is the HTTP status for the API."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


class RecordingUnavailable(ListenError):
    """The catalog entry is gone or a completed search yielded no matching full recording."""

    def __init__(self, message: str):
        super().__init__(404, message)


@dataclass
class Choice:
    ref: str
    kind: Kind
    artist: str
    title: str
    duration_s: int | None = None
    candidate: Candidate | None = None  # kind "full"
    alternates: list[Candidate] = field(default_factory=list)  # "full": next files when `candidate` doesn't open
    query: dict | None = None  # catalog query + deezer_track_id (the library check of a remembered pick)
    pquery: dict | None = None  # the query the providers were searched with (Cyrillic original)
    recording: str | None = None  # shared by the catalog addresses of this recording
    path: Path | None = None  # kind "library"
    nd_song_id: str | None = None  # kind "library", once Navidrome has scanned the file
    source: StreamSource | None = None  # upstream that opened last (URL after redirects); renewed when it fails
    local: Path | None = None  # "full" from a source without plain HTTP audio: the copy the Hub downloaded
    heard: bool = False  # the user has listened to it
    verified: bool = False  # "full": the candidate passed the track-page check (or needs none)
    checking: asyncio.Task | None = None  # the check after the first listen
    sources_checked: bool = False
    at: float = field(default_factory=time.monotonic)

    def fresh(self) -> bool:
        return time.monotonic() - self.at < MEM_TTL_S

    @property
    def audio_ref(self) -> str | None:
        if self.candidate and self.candidate.provider == "yandex":
            return f"ym:{self.candidate.provider_id}"
        return None


@dataclass
class _Job[T]:
    task: asyncio.Task[T]
    prio: Priority
    candidate: Candidate | None = None


@dataclass(eq=False)
class _Copy:
    """The server copy of a picked file: downloaded to the Hub's disk, read by streams while it grows."""

    cand: Candidate  # the file it is a copy of
    path: Path
    prio: Priority  # background: loaded ahead; it yields to copies of played tracks
    media_type: str = "audio/mpeg"
    size: int | None = None  # from the first upstream response
    have: int = 0  # bytes on disk
    done: bool = False
    failed: ListenError | None = None
    readers: int = 0  # streams of a played track reading it
    task: asyncio.Task | None = None
    cond: asyncio.Condition = field(default_factory=asyncio.Condition)
    # loaded ahead as a start only: the download stops at this many bytes until the rest is wanted (`go`)
    limit: int | None = None
    go: asyncio.Event = field(default_factory=asyncio.Event)

    def whole(self) -> None:
        """The rest of the file is wanted now."""
        self.limit = None
        self.go.set()

    def settled(self) -> bool:
        return self.done or self.failed is not None

    async def until(self, ready: Callable[[], bool]) -> None:
        async with self.cond:
            await self.cond.wait_for(ready)

    async def changed(self) -> None:
        async with self.cond:
            self.cond.notify_all()


@dataclass
class Media:
    """What a stream request gets: a file on disk (`path`), or a `body` (a growing server copy or the upstream)
    with its status and headers. Neither: an empty answer with `status` (416)."""

    choice: Choice
    path: Path | None = None
    body: AsyncIterator[bytes] | None = None
    status: int = 200
    headers: dict[str, str] = field(default_factory=dict)
    media_type: str | None = None  # None: by the file's name
    variant: str | None = None  # `light.LIGHT`/`ORIGINAL`/`PENDING` for a stream asked for the light variant
    close: Callable[[], Awaitable[None]] | None = None  # after the answer (the body may never have been read)


_choices: dict[str, Choice] = {}


_inflight: dict[str, _Job[Choice]] = {}


_fetching: dict[str, _Job[Path]] = {}  # ref -> download of a local copy (`_predownload`)


_copies: dict[str, _Copy] = {}  # ref -> server copy of its picked file


_missed: dict[str, float] = {}  # ref -> monotonic time until which the prefetch skips it


_tasks: set[asyncio.Task] = set()  # fire-and-forget work (kept referenced until done)


# Audio is proxied over HTTP/1.1: on a shared HTTP/2 connection a stream the player abandons (track switch, seek)
# leaves its unread data counted against the connection window, and after a couple of them the next stream gets
# headers but no data (seen with the hitmoz CDN).
_media: httpx.AsyncClient | None = None




# What a player may say it cannot play (`cant`), by the media types of the files: a format each
FORMATS = {"audio/ogg": "ogg", "audio/opus": "ogg", "audio/webm": "webm", "video/webm": "webm", "audio/flac": "flac"}




async def _track_addresses(ref: str) -> list[str]:
    async with session_scope() as s:
        track = await by_ref(s, ref)
        if track is not None:
            songs = (await s.execute(
                select(TrackFile.nd_song_id).where(TrackFile.track_id == track.id, TrackFile.nd_song_id.is_not(None))
            )).scalars().all()
            nd_refs = [f"nd:{sid}" for sid in songs if sid]
            return list(dict.fromkeys(r for r in (f"lib:{track.id}", ref, track.ref, *nd_refs) if r))
    return [ref]


def is_file_ref(ref: str) -> bool:
    return ref.startswith(FILE_REF + ":")


async def remember_files(cands: list[Candidate]) -> None:
    """Files just shown in search or download details, playable and downloadable by their `file_ref`."""
    fresh: list[Choice] = []
    for cand in cands:
        ref = file_ref(cand.provider, cand.provider_id)
        hit = _choices.get(ref)
        if hit and hit.fresh() and hit.candidate == cand:
            continue  # the same file, maybe opened already
        c = Choice(ref, "full", cand.artist, cand.title, cand.duration_s, candidate=cand, verified=True,
                   local=hit.local if hit is not None else None)
        _choices[ref] = c
        fresh.append(c)
    if fresh:
        _prune()
        await cache_set_many({pick_key(c.ref): _payload(c) for c in fresh}, KEEP_S)


async def open_stream(choice: Choice, range_header: str | None, *, allow_alternates: bool = True) -> tuple[httpx.Response, StreamSource]:
    """Upstream response (not read yet) for the client's Range. A link that stopped working (expired CDN URL,
    dead mirror) is renewed from the candidate once; a candidate that still doesn't open gives way to the next."""
    last = ""
    while True:
        cand = choice.candidate
        for _ in range(2):
            try:
                src = choice.source or await _upstream(choice)
            except ListenError as e:
                last = str(e)
                break
            headers = httpx.Headers(src.client.headers)  # the provider's own (hitmoz: Accept-Language)
            headers.update(src.headers)
            headers["Accept-Encoding"] = "identity"
            if range_header:
                headers["Range"] = range_header
            media = _media_client()
            try:
                resp = await media.send(media.build_request("GET", src.url, headers=headers), stream=True,
                                        follow_redirects=True)
            except httpx.HTTPError as e:
                last = repr(e)
                choice.source = None
                continue
            ctype = resp.headers.get("content-type", "").split(";")[0].strip().lower()
            if resp.status_code == 416 or (
                resp.status_code in (200, 206)
                and (ctype.startswith(_PLAYABLE_TYPES) or ctype in ("", "application/octet-stream"))
            ):
                choice.source = replace(src, url=str(resp.url))  # later Range requests skip the redirects
                return resp, src
            last = f"HTTP {resp.status_code} {ctype}".strip()
            await resp.aclose()
            choice.source = None
        if choice.candidate is cand:  # (a concurrent request may have moved on already)
            if not allow_alternates or choice.kind != "full" or not choice.alternates:
                raise ListenError(502, f"Источник не отдаёт файл ({last})")
            if cand is not None:
                _defer_source(choice, cand)
            next_file = next((a for a in choice.alternates if not _deferred(choice.recording, a)), None)
            if next_file is None:
                raise ListenError(502, f"Источник не отдаёт файл ({last})")
            log.info("listen %s: %s does not open (%s), next file", choice.ref, cand.page_url if cand else "", last)
            choice.alternates.remove(next_file)
            choice.candidate = next_file
            choice.source = None
            choice.verified = choice.candidate.enriched


def _media_client() -> httpx.AsyncClient:
    global _media
    if _media is None:
        _media = make_client(timeout=30, http2=False)
    return _media


def _spawn(coro: Coroutine[Any, Any, Any], *, background: bool = False, prio: Priority | None = None) -> asyncio.Task:
    if prio is None and background:
        prio = Priority(True)
    t = asyncio.create_task(coro, context=priority_context(prio) if prio else None)
    _tasks.add(t)

    def done(t: asyncio.Task) -> None:
        _tasks.discard(t)
        if not t.cancelled() and (e := t.exception()):
            log.warning("listen: background work failed: %r", e)

    t.add_done_callback(done)
    return t


def _prune() -> None:
    for k in [k for k, c in _choices.items() if not c.fresh()]:
        del _choices[k]
    if len(_choices) >= MEM_MAX:
        for k, _ in sorted(_choices.items(), key=lambda kc: kc[1].at)[: len(_choices) - MEM_MAX + 1]:
            del _choices[k]
    now = time.monotonic()
    for k in [k for k, until in _missed.items() if until <= now]:
        del _missed[k]


_source_backoff: dict[tuple[str, str, str], float] = {}


def _defer_source(choice: Choice, candidate: Candidate) -> None:
    if choice.recording is not None:
        if len(_source_backoff) >= 8192:
            _source_backoff.pop(next(iter(_source_backoff)))
        _source_backoff[choice.recording, candidate.provider, candidate.provider_id] = time.monotonic() + SOURCE_BACKOFF_S


def _deferred(recording: str | None, candidate: Candidate) -> bool:
    return recording is not None and (
        _source_backoff.get((recording, candidate.provider, candidate.provider_id), 0) > time.monotonic()
    )


async def _upstream(choice: Choice) -> StreamSource:
    assert choice.kind == "full" and choice.candidate is not None
    provider = svc.providers.get(choice.candidate.provider)
    if provider is None:
        raise ListenError(404, "Источник отключён")
    try:
        return await provider.stream(choice.candidate)
    except (*EXTERNAL_ERRORS, ValueError, RuntimeError) as e:
        raise ListenError(502, str(e)) from e


def _payload(c: Choice) -> dict:
    return {
        "kind": c.kind,
        "artist": c.artist,
        "title": c.title,
        "duration_s": c.duration_s,
        "candidate": c.candidate.model_dump(mode="json") if c.candidate else None,
        "alternates": [a.model_dump(mode="json") for a in c.alternates],
        "query": c.query,
        "pquery": c.pquery,
        "recording": c.recording,
        "heard": c.heard,
        "verified": c.verified,
        "sources": _source_names(c.pquery),
    }


def _source_names(pquery: dict | None) -> list[str]:
    """The sources a pick of this query is searched in, in order (with the download fallback)."""
    return [p.name for p in svc.provider_order(TrackQuery(**pquery), for_download=True)] if pquery else []


async def close_media() -> None:
    """The client the audio is proxied with is closed; the next stream opens a new one."""
    global _media
    if _media is not None:
        await _media.aclose()
    _media = None
