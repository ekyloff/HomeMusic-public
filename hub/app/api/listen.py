"""Listening to catalog tracks before downloading them (see app/listen.py)."""

from __future__ import annotations

import asyncio
import ipaddress
from pathlib import Path
from typing import Literal
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import FileResponse, Response, StreamingResponse
from starlette.background import BackgroundTask

from app import activity, listen
from app.api.schemas.downloads import ListenOut, ListenPrefetchIn, ListenPrefetchOut
from app.auth import current_user
from app.config import get_settings
from app.db import session_scope
from app.events import bus
from app.imports import core
from app.library import tracks as registry
from app.library.files import main_of
from app.library.owned import file_out
from app.library.tracks import by_ref
from app.listen import ahead as listen_ahead
from app.listen import copies, state
from app.listen import resolve as listen_resolve
from app.models.accounts import User
from app.schema import Schema

router = APIRouter(prefix="/api/listen", tags=["listen"])


@router.get("", response_model=ListenOut)
async def resolve(ref: str, ahead: Literal["whole", "head"] | None = None, cant: str | None = None,
                  can: str | None = None, user: User = Depends(current_user)):
    """Picks the file (may take a while: providers are searched), then the client plays `stream_url`. `ahead`: the
    client's queue plays the track soon — the Hub opens the file and copies it to its disk now (`listen.load_ahead`):
    "whole" for the track that plays next, "head" for the ones after it (their start only). `cant`, `can`: as of the
    stream — the next track in a format the player cannot play gets its copy now."""
    try:
        c = await listen_resolve.choose(ref, background=ahead == "head")
    except state.ListenError as e:
        if isinstance(e, state.RecordingUnavailable):
            bus.publish(user.id, "recording", {"ref": ref, "unavailable": True})
        raise HTTPException(e.status, str(e)) from e
    bus.publish(user.id, "recording", {"ref": ref, "unavailable": False})
    if ahead:
        listen_ahead.load_ahead(c, whole=ahead == "whole", cant=listen.parse_cant(cant), can=listen.parse_can(can))
    cand = c.candidate
    async with session_scope() as s:
        track_id = None
        if c.nd_song_id:
            track_id = (await registry.ids_by_songs(s, {c.nd_song_id})).get(c.nd_song_id)
        if track_id is None and (track := await by_ref(s, c.ref)) is not None:
            track_id = track.id
        # an own file: what it is and where it came from (a file picked at a source says only its source)
        own = await main_of(s, track_id) if c.kind == "library" and track_id else None
    file = file_out(own) if own else None
    return ListenOut(
        ref=c.ref,
        kind=c.kind,
        artist=c.artist,
        title=c.title,
        duration_s=c.duration_s,
        provider=cand.provider if cand else None,
        bitrate_kbps=file.bitrate_kbps if file else cand.bitrate_kbps if cand else None,
        source=file.source if file else cand.provider if cand else None,
        codec=file.codec if file else None,
        sounds_like_kbps=file.sounds_like_kbps if file else None,
        file_uid=file.uid if file else None,
        audio_ref=c.audio_ref,
        page_url=cand.page_url if cand else None,
        nd_song_id=c.nd_song_id,
        track_id=track_id,
        loudness_lufs=file.loudness_lufs if file else None,
        sample_peak=file.sample_peak if file else None,
        music_start_ms=file.music_start_ms if file else None,
        music_end_ms=file.music_end_ms if file else None,
        bpm=file.bpm if file else None,
        musical_key=file.musical_key if file else None,
        stream_url=f"/api/listen/stream?ref={quote(c.ref, safe='')}",
    )


class ListenStorageOut(Schema):
    count: int  # tracks the Hub keeps copies of
    bytes: int
    keep_days: int  # a copy unheard this long goes
    limit_bytes: int  # past this, the least recently heard go first


@router.get("/storage", response_model=ListenStorageOut)
async def storage(user: User = Depends(current_user)):
    """The Hub's copies of the tracks listened to (`app.listen`, server copies): what they take and how long they stay."""
    count, total = await asyncio.to_thread(copies.copies_usage)
    return ListenStorageOut(count=count, bytes=total, keep_days=copies.LOCAL_KEEP_S // 86400,
                            limit_bytes=copies.LOCAL_MAX_BYTES)


@router.post("/prefetch", response_model=ListenPrefetchOut)
async def prefetch(body: ListenPrefetchIn, user: User = Depends(current_user)):
    """The tracks on the user's screen, top first: the Hub picks their files in the background (replaces the
    previous list)."""
    return ListenPrefetchOut(queued=listen_ahead.prefetch(user.id, body.refs))


ACCEL_HEADER = "x-homemusic-accel"  # set by the gateway (gateway/direct/Caddyfile) on what it passes to the Hub
ACCEL_PREFIX = "/_files"


_TRUSTED_ACCEL_NETS = tuple(
    ipaddress.ip_network(cidr)
    for cidr in ("127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "::1/128", "fc00::/7")
)


def _trusted_accel_peer(host: str | None) -> bool:
    if not host:
        return False
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        return False
    return any(addr in net for net in _TRUSTED_ACCEL_NETS)


def accel_path(request: Request, path: Path) -> str | None:
    """Where the gateway finds the file, when it sends files itself: the Hub checks who asks and picks the file,
    and answers with its place (`X-Accel-Redirect`) instead of its bytes — Caddy reads it from the disk, with the
    ranges a seek asks for, and Python sends no audio. The music folder and the Hub's data folder are the ones the
    gateway has (docker-compose.yml: under /srv/_files); a file elsewhere, or a request not through the gateway, is
    sent by the Hub."""
    mode = request.headers.get(ACCEL_HEADER)
    if mode not in ("1", "music"):
        return None
    if not _trusted_accel_peer(request.client.host if request.client else None):
        return None
    s = get_settings()
    resolved = path.resolve()
    roots = (("music", s.music_root),) if mode == "music" else (("music", s.music_root), ("data", s.data_dir))
    for name, root in roots:
        root_resolved = root.resolve()
        if resolved.is_relative_to(root_resolved):
            rel = resolved.relative_to(root_resolved)
            return f"{ACCEL_PREFIX}/{name}/{quote(rel.as_posix())}"
    return None


@router.get("/stream", response_class=Response)
async def stream(ref: str, request: Request, q: str | None = None, cant: str | None = None, can: str | None = None,
                 fresh: bool = False, v: str | None = None, user: User = Depends(current_user)):
    """Audio of the chosen file (Range → 206): the library file, the server copy of the picked file (read while
    it downloads), or the copy of a file of a source without plain HTTP audio.
    `q=mobile`: the light variant for a metered network (Opus copy of a heavy file, `app.light`); the answer says
    which variant it is in `X-HomeMusic-Variant`.
    `cant=ogg,webm,flac`: the formats the player cannot play — a file in one of them comes as its copy (m4a): Opus put
    into MP4 as it is if the player says `can=opus-mp4`, else AAC."""
    activity.note()  # played, or fetched to a device: background work gives way (`app.activity`)
    rng = request.headers.get("range") or ""
    # the app loads the next tracks of its queue ahead (`X-HomeMusic-Prefetch`): that is no listen yet, its
    # `start` event is (app/api/plays.py), and its server copy waits for those of played tracks
    ahead = request.headers.get("x-homemusic-prefetch") == "1"
    if fresh and not ahead:
        await listen.forget(ref)
    try:
        m = await listen.open_media(ref, rng or None, ahead=ahead, quality=q, cant=listen.parse_cant(cant),
                                    can=listen.parse_can(can))
    except state.ListenError as e:
        if isinstance(e, state.RecordingUnavailable):
            bus.publish(user.id, "recording", {"ref": ref, "unavailable": True})
        raise HTTPException(e.status, str(e)) from e
    if m.choice.kind == "full" and not ahead and (not rng or rng.startswith("bytes=0-")):
        await core.listened(user.id, ref)  # a track of an economy import is downloaded once listened to
    variant = {"X-HomeMusic-Listen-Kind": m.choice.kind}
    if m.choice.candidate is not None:
        variant["X-HomeMusic-Source"] = m.choice.candidate.provider
    if m.choice.audio_ref:
        variant["X-HomeMusic-Audio-Ref"] = m.choice.audio_ref
    if m.variant:
        variant["X-HomeMusic-Variant"] = m.variant
    if m.path is not None:
        media_type = m.media_type or listen_ahead.local_media_type(m.path)
        if (inner := accel_path(request, m.path)) is not None:
            # the gateway (Caddy) sends the file itself: the Hub has only said which one (`accel_path`)
            return Response(status_code=200, headers={
                "Cache-Control": "no-store", **variant, "X-Accel-Redirect": inner,
                "Content-Type": media_type})
        return FileResponse(m.path, media_type=media_type, headers={"Cache-Control": "no-store", **variant})
    headers = {**m.headers, "accept-ranges": "bytes", "cache-control": "no-store", **variant}
    if m.body is None:
        return Response(status_code=m.status, headers=headers)
    return StreamingResponse(m.body, status_code=m.status, headers=headers, media_type=m.media_type,
                             background=BackgroundTask(m.close) if m.close else None)
