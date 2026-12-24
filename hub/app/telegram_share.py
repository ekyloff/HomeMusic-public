"""Domain preparation and multi-group batching for sharing playlists and albums to Telegram."""

from __future__ import annotations

import asyncio
import io
import logging
import re
from dataclasses import dataclass
from pathlib import Path

import httpx
from fastapi import HTTPException
from mutagen import MutagenError
from PIL import Image, ImageOps
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app import light, links, playlists, quotas, telegram, telegram_chats
from app.auth import user_navidrome
from app.catalog import release_records
from app.config import get_settings
from app.errors import EXTERNAL_ERRORS
from app.library import cards, tagger
from app.library.navidrome import SubsonicError
from app.library.owned import annotate_albums
from app.library.versions import label_of
from app.models.accounts import User
from app.models.library import Album, Track, TrackFile
from app.models.playlists import Playlist, PlaylistCover, PlaylistItem
from app.net import make_client

log = logging.getLogger(__name__)

LIGHT_WAIT_S = 120
MEDIA_GROUP_MAX_ITEMS = 10
MEDIA_GROUP_MAX_BYTES = 45 * 1024 * 1024
COLLECTION_COVER_PX = 600
COLLECTION_COVER_MAX_BYTES = 20 * 1024 * 1024
TELEGRAM_AUDIO_SUFFIXES = frozenset({".mp3", ".m4a"})


@dataclass(frozen=True)
class PreparedTrackAudio:
    track: Track
    src: Path
    path: Path
    size: int
    is_light: bool


@dataclass(frozen=True)
class PreparedCollectionShare:
    name: str
    total_tracks: int
    batches: list[list[telegram.PlaylistAudioItem]]
    tracks_sent: int
    any_light: bool
    cover: bytes | None
    open_url: str | None
    favorite_data: str | None
    queue_data: str | None


def collage_jpeg(raws: list[bytes], size: int) -> bytes:
    """Build a square 2x2 collage (when >= 4 images decode) or single cropped square cover."""
    imgs: list[Image.Image] = []
    for raw in raws:
        try:
            imgs.append(ImageOps.exif_transpose(Image.open(io.BytesIO(raw))).convert("RGB"))
        except (OSError, ValueError, Image.DecompressionBombError) as e:
            log.debug("collage: skipping unreadable image: %r", e)
            continue
    if not imgs:
        raise ValueError("no valid cover images")
    px = max(48, min(size, COLLECTION_COVER_PX))
    if len(imgs) >= 4:
        half = px // 2
        px = half * 2
        canvas = Image.new("RGB", (px, px))
        for idx, im in enumerate(imgs[:4]):
            tile = ImageOps.fit(im, (half, half), Image.Resampling.LANCZOS)
            canvas.paste(tile, ((idx % 2) * half, (idx // 2) * half))
    else:
        canvas = ImageOps.fit(imgs[0], (px, px), Image.Resampling.LANCZOS)
    out = io.BytesIO()
    canvas.save(out, "JPEG", quality=86)
    return out.getvalue()


async def prepare_audio(src: Path, track_id: int) -> tuple[Path, bool]:
    """Return `(path, is_light)` guaranteed to be `.mp3` or AAC `.m4a` within Telegram's 50 MB bot limit."""
    stat = await asyncio.to_thread(src.stat)
    ident = f"lib:{track_id}:{stat.st_size}:{stat.st_mtime_ns}"
    oversize = stat.st_size > telegram.MAX_FILE_BYTES
    suffix = src.suffix.lower()
    needs_transcode = oversize or suffix not in TELEGRAM_AUDIO_SUFFIXES
    if not needs_transcode and suffix == ".m4a":
        codec = await light.codec(src, ident)
        if codec not in (None, "aac", "mp3"):
            needs_transcode = True
    if not needs_transcode:
        return src, False

    encodings = (light.AAC,) if oversize else (light.PLAYABLE, light.AAC)
    last_err: Exception | None = None
    for enc in encodings:
        try:
            copy = await asyncio.wait_for(light.convert(src, ident, enc), timeout=LIGHT_WAIT_S)
        except (RuntimeError, OSError, TimeoutError) as e:
            last_err = e
            log.warning("telegram: %s conversion of %s failed: %r", enc.name, src.name, e)
            continue
        if (await asyncio.to_thread(copy.stat)).st_size <= telegram.MAX_FILE_BYTES:
            return copy, oversize

    if oversize:
        raise HTTPException(413, "Файл больше 50 МБ — Telegram не принимает такие от ботов")
    raise HTTPException(502, "Не удалось подготовить аудиофайл для Telegram") from last_err


async def _force_aac(src: Path, track_id: int) -> Path | None:
    stat = await asyncio.to_thread(src.stat)
    ident = f"lib:{track_id}:{stat.st_size}:{stat.st_mtime_ns}"
    try:
        return await asyncio.wait_for(light.convert(src, ident, light.AAC), timeout=LIGHT_WAIT_S)
    except (RuntimeError, OSError, TimeoutError) as e:
        log.warning("telegram: AAC compression of %s failed: %r", src.name, e)
        return None


def pack_media_group_batches(items: list[PreparedTrackAudio]) -> list[list[PreparedTrackAudio]]:
    """Split prepared audio tracks in order into batches of `<= 10` items and `<= 45 MB` total per batch.

    An individual track between 45 MB and 50 MB is placed in a 1-item batch (sent via `sendAudio`).
    """
    batches: list[list[PreparedTrackAudio]] = []
    cur: list[PreparedTrackAudio] = []
    cur_bytes = 0
    for item in items:
        if item.size > MEDIA_GROUP_MAX_BYTES:
            if cur:
                batches.append(cur)
                cur = []
                cur_bytes = 0
            batches.append([item])
            continue
        if cur and (len(cur) >= MEDIA_GROUP_MAX_ITEMS or cur_bytes + item.size > MEDIA_GROUP_MAX_BYTES):
            batches.append(cur)
            cur = []
            cur_bytes = 0
        cur.append(item)
        cur_bytes += item.size
    if cur:
        batches.append(cur)
    return batches


async def _prepare_track_batches(
    s: AsyncSession,
    unique_ids: list[int],
    by_id: dict[int, tuple[Track, str | None]],
    *,
    missing_error: str,
) -> tuple[list[list[telegram.PlaylistAudioItem]], bool]:
    if not unique_ids:
        return [], False

    lib_dir = get_settings().library_dir
    prepared: list[PreparedTrackAudio] = []
    any_light = False

    for tid in unique_ids:
        found = by_id.get(tid)
        if found is None:
            raise HTTPException(404, missing_error)
        track, rel_path = found
        if not rel_path:
            raise HTTPException(400, f"Трек «{track.title}» ещё не скачан на сервер")
        src = lib_dir / rel_path
        if not await asyncio.to_thread(src.is_file):
            raise HTTPException(404, f"Файл трека «{track.title}» не найден в библиотеке")
        path, is_light = await prepare_audio(src, track.id)
        size = (await asyncio.to_thread(path.stat)).st_size
        if size > MEDIA_GROUP_MAX_BYTES:
            aac = await _force_aac(src, track.id)
            if aac is not None:
                aac_size = (await asyncio.to_thread(aac.stat)).st_size
                if aac_size < size:
                    path, size, is_light = aac, aac_size, True
        if size > telegram.MAX_FILE_BYTES:
            raise HTTPException(413, f"Трек «{track.title}» больше 50 МБ — Telegram не принимает такие от ботов")
        prepared.append(PreparedTrackAudio(track=track, src=src, path=path, size=size, is_light=is_light))
        any_light = any_light or is_light

    raw_batches = pack_media_group_batches(prepared)
    out_batches: list[list[telegram.PlaylistAudioItem]] = []
    for batch in raw_batches:
        out_items: list[telegram.PlaylistAudioItem] = []
        for entry in batch:
            try:
                cov = await asyncio.to_thread(tagger.read_cover, entry.src)
            except (tagger.UnsupportedFormat, MutagenError, OSError, ValueError):
                cov = None
            version_label = await label_of(s, entry.track.id)
            display_title = f"{entry.track.title} ({version_label})" if version_label else entry.track.title
            fname = re.sub(r'[\\/:*?"<>|\x00-\x1f]', " ", f"{entry.track.artist} - {entry.track.title}").strip()[:120] or "track"
            out_items.append(telegram.PlaylistAudioItem(
                path=entry.path,
                filename=f"{fname}{entry.path.suffix.lower()}",
                title=display_title,
                performer=entry.track.artist,
                duration_s=entry.track.duration_s,
                cover=cov,
            ))
        out_batches.append(out_items)
    return out_batches, any_light


async def _playlist_cover_bytes(s: AsyncSession, playlist_id: int) -> bytes | None:
    own = await s.get(PlaylistCover, playlist_id)
    if own is not None and own.image:
        return own.image

    raws: list[bytes] = []
    lib_dir = get_settings().library_dir
    rows = list((await s.scalars(
        select(TrackFile.path)
        .join(PlaylistItem, PlaylistItem.track_id == TrackFile.track_id)
        .where(PlaylistItem.playlist_id == playlist_id, TrackFile.main.is_(True))
        .order_by(PlaylistItem.position, PlaylistItem.id)
        .limit(16)
    )).all())
    seen_hashes: set[int] = set()
    for rel in rows:
        if len(raws) >= 4 or not rel:
            continue
        src = lib_dir / rel
        if not await asyncio.to_thread(src.is_file):
            continue
        try:
            cov = await asyncio.to_thread(tagger.read_cover, src)
        except (tagger.UnsupportedFormat, MutagenError, OSError, ValueError) as e:
            log.debug("telegram: unreadable cover in %s: %r", rel, e)
            continue
        if cov and (h := hash(cov)) not in seen_hashes:
            seen_hashes.add(h)
            raws.append(cov)

    if len(raws) < 4:
        urls = await playlists.collage_cover_urls(s, playlist_id, limit=4)
        if urls:
            async with make_client(timeout=10) as client:
                async def fetch_one(url: str) -> bytes | None:
                    try:
                        r = await client.get(url)
                        r.raise_for_status()
                        return r.content if len(r.content) <= COLLECTION_COVER_MAX_BYTES else None
                    except (*EXTERNAL_ERRORS, ValueError):
                        return None

                got = await asyncio.gather(*(fetch_one(u) for u in urls))
            for b in got:
                if b and len(raws) < 4 and (h := hash(b)) not in seen_hashes:
                    seen_hashes.add(h)
                    raws.append(b)

    if not raws:
        return None
    try:
        return await asyncio.to_thread(collage_jpeg, raws[:4], COLLECTION_COVER_PX)
    except (ValueError, OSError) as e:
        log.info("telegram: playlist %s collage failed: %r", playlist_id, e)
        return None


async def prepare_playlist_share(
    s: AsyncSession,
    user: User,
    *,
    playlist_id: str,
    track_ids: list[int],
) -> PreparedCollectionShare:
    if not playlist_id.isdigit():
        raise HTTPException(404, "Плейлист не найден")
    p = await s.get(Playlist, int(playlist_id))
    if p is None or p.kind != "user" or (p.user_id != user.id and not p.is_public):
        raise HTTPException(404, "Плейлист не найден")

    max_tracks = quotas.limits_for(user).tg_share_tracks
    unique_ids = list(dict.fromkeys(track_ids))
    if len(unique_ids) > max_tracks:
        raise HTTPException(400, f"Ваш лимит отправки в Telegram — не больше {max_tracks} треков за раз")

    total_tracks = int(await s.scalar(select(func.count(PlaylistItem.id)).where(PlaylistItem.playlist_id == p.id)) or 0)
    by_id: dict[int, tuple[Track, str | None]] = {}
    if unique_ids:
        rows = (await s.execute(
            select(Track, TrackFile.path)
            .join(PlaylistItem, PlaylistItem.track_id == Track.id)
            .outerjoin(TrackFile, (TrackFile.track_id == Track.id) & TrackFile.main.is_(True))
            .where(PlaylistItem.playlist_id == p.id, PlaylistItem.track_id.in_(unique_ids))
        )).all()
        by_id = {t.id: (t, rel_path) for t, rel_path in rows}

    batches, any_light = await _prepare_track_batches(
        s,
        unique_ids,
        by_id,
        missing_error="Один из выбранных треков не найден в этом плейлисте",
    )
    sent_count = sum(len(b) for b in batches)
    cover_bytes = await _playlist_cover_bytes(s, p.id) if not sent_count else None
    return PreparedCollectionShare(
        name=p.name,
        total_tracks=total_tracks,
        batches=batches,
        tracks_sent=sent_count,
        any_light=any_light,
        cover=cover_bytes,
        open_url=links.playlist_open_url(p.id),
        favorite_data=telegram_chats.playlist_button_data(p, "like"),
        queue_data=telegram_chats.playlist_button_data(p, "queue"),
    )


async def _album_cover_bytes(
    s: AsyncSession,
    *,
    local: Album | None,
    allowed_ids: set[int],
    external_url: str | None,
) -> bytes | None:
    lib_dir = get_settings().library_dir
    if local is not None and local.cover_path:
        cover_file = lib_dir / local.cover_path
        if await asyncio.to_thread(cover_file.is_file):
            try:
                data = await asyncio.to_thread(cover_file.read_bytes)
                if data and len(data) <= COLLECTION_COVER_MAX_BYTES:
                    return data
            except OSError:
                log.debug("telegram: could not read album cover %s", cover_file)

    if allowed_ids:
        rel_paths = list((await s.scalars(
            select(TrackFile.path)
            .join(Track, Track.id == TrackFile.track_id)
            .where(Track.id.in_(allowed_ids), TrackFile.main.is_(True))
            .order_by(Track.disc_no, Track.track_no, Track.id)
            .limit(4)
        )).all())
        for rel in rel_paths:
            if not rel:
                continue
            src = lib_dir / rel
            if not await asyncio.to_thread(src.is_file):
                continue
            try:
                cov = await asyncio.to_thread(tagger.read_cover, src)
            except (tagger.UnsupportedFormat, MutagenError, OSError, ValueError) as e:
                log.debug("telegram: unreadable album track cover in %s: %r", rel, e)
                continue
            if cov:
                return cov

    if external_url and external_url.startswith(("http://", "https://")):
        try:
            async with make_client(timeout=10) as client:
                r = await client.get(external_url)
                r.raise_for_status()
                if r.content and len(r.content) <= COLLECTION_COVER_MAX_BYTES:
                    return r.content
        except (*EXTERNAL_ERRORS, ValueError):
            return None
    return None


async def _resolve_album_meta(
    s: AsyncSession,
    user: User,
    *,
    album_ref: str | None,
    nd_album_id: str | None,
) -> tuple[str, str, int, set[int], Album | None, str | None, str | None]:
    ref = (album_ref or "").strip()
    nd_id = (nd_album_id or "").strip()

    if ref.startswith("lib:") and ref[4:].isdigit():
        local = await s.get(Album, int(ref[4:]))
        if local is None:
            raise HTTPException(404, "Альбом не найден")
        ids = set((await s.scalars(select(Track.id).where(Track.album_id == local.id))).all())
        return (
            local.title,
            local.album_artist,
            len(ids),
            ids,
            local,
            None,
            links.album_open_url(album_ref=ref),
        )

    if ref:
        cat_album, _, registered, _ = await release_records.release_record(s, ref)
        annotated = (await annotate_albums(s, [cat_album], user.id))[0]
        local = await s.get(Album, registered.album_id) if (registered and registered.album_id) else None
        allowed_ids = {t.library_track_id for t in (annotated.tracks or []) if t.library_track_id is not None}
        if local is not None:
            local_ids = set((await s.scalars(select(Track.id).where(Track.album_id == local.id))).all())
            allowed_ids |= local_ids
        canonical_ref = str(annotated.release_id) if annotated.release_id else annotated.ref
        total = len(annotated.tracks or []) or int(annotated.nb_tracks or 0)
        ext_cover = annotated.cover_url or annotated.cover_small_url
        return (
            annotated.title,
            annotated.artist,
            total,
            allowed_ids,
            local,
            ext_cover,
            links.album_open_url(album_ref=canonical_ref),
        )

    if nd_id:
        nd = user_navidrome(user)
        try:
            raw = await nd.get_album(nd_id)
        except SubsonicError as e:
            if e.code == 70:
                raise HTTPException(404, "Альбом не найден") from e
            if e.code == 50:
                raise HTTPException(403, "Нет прав на это в библиотеке") from e
            raise HTTPException(502, f"Navidrome: {e.message}") from e
        except httpx.HTTPError as e:
            raise HTTPException(502, "Navidrome не отвечает") from e
        finally:
            await nd.aclose()
        if not raw.get("id"):
            raise HTTPException(404, "Альбом не найден")
        songs = await cards.of_songs(s, raw.get("song") or [])
        allowed_ids = {t.library_track_id for t in songs if t.library_track_id is not None}
        local: Album | None = None
        if allowed_ids:
            album_ids = {aid for aid in (await s.scalars(select(Track.album_id).where(Track.id.in_(allowed_ids)))).all() if aid is not None}
            if len(album_ids) == 1:
                local = await s.get(Album, next(iter(album_ids)))
        title = local.title if local else str(raw.get("name") or raw.get("title") or "Альбом")
        artist = local.album_artist if local else str(raw.get("artist") or "")
        total = len(songs) or int(raw.get("songCount") or 0)
        open_link = links.album_open_url(album_ref=f"lib:{local.id}") if local else links.album_open_url(nd_album_id=nd_id)
        return title, artist, total, allowed_ids, local, None, open_link

    raise HTTPException(400, "Не указан альбом для отправки")


async def prepare_album_share(
    s: AsyncSession,
    user: User,
    *,
    album_ref: str | None,
    nd_album_id: str | None,
    track_ids: list[int],
) -> PreparedCollectionShare:
    max_tracks = quotas.limits_for(user).tg_share_tracks
    unique_ids = list(dict.fromkeys(track_ids))
    if len(unique_ids) > max_tracks:
        raise HTTPException(400, f"Ваш лимит отправки в Telegram — не больше {max_tracks} треков за раз")

    title, artist, total_tracks, allowed_ids, local, ext_cover, open_url = await _resolve_album_meta(
        s,
        user,
        album_ref=album_ref,
        nd_album_id=nd_album_id,
    )
    by_id: dict[int, tuple[Track, str | None]] = {}
    if unique_ids:
        invalid = [tid for tid in unique_ids if tid not in allowed_ids]
        if invalid:
            raise HTTPException(404, "Один из выбранных треков не принадлежит этому альбому")
        rows = (await s.execute(
            select(Track, TrackFile.path)
            .outerjoin(TrackFile, (TrackFile.track_id == Track.id) & TrackFile.main.is_(True))
            .where(Track.id.in_(unique_ids))
        )).all()
        by_id = {t.id: (t, rel_path) for t, rel_path in rows}

    batches, any_light = await _prepare_track_batches(
        s,
        unique_ids,
        by_id,
        missing_error="Один из выбранных треков не найден в этом альбоме",
    )
    sent_count = sum(len(b) for b in batches)
    cover_bytes = (
        await _album_cover_bytes(s, local=local, allowed_ids=allowed_ids, external_url=ext_cover)
        if not sent_count
        else None
    )
    display_name = f"{artist} — {title}" if artist else title
    return PreparedCollectionShare(
        name=display_name,
        total_tracks=total_tracks,
        batches=batches,
        tracks_sent=sent_count,
        any_light=any_light,
        cover=cover_bytes,
        open_url=open_url,
        favorite_data=None,
        queue_data=None,
    )
