"""Telegram transport for the Hub's shared bot."""

from __future__ import annotations

import asyncio
import html
import io
import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from aiogram import Bot
from aiogram.client.session.aiohttp import AiohttpSession
from aiogram.exceptions import (
    TelegramAPIError,
    TelegramConflictError,
    TelegramEntityTooLarge,
    TelegramForbiddenError,
    TelegramNetworkError,
    TelegramNotFound,
    TelegramRetryAfter,
    TelegramUnauthorizedError,
)
from aiogram.types import BufferedInputFile, FSInputFile, InlineKeyboardButton, InlineKeyboardMarkup, InputMediaAudio
from aiogram.utils.token import TokenValidationError, validate_token
from PIL import Image

from app import outbound
from app.config import get_settings
from app.errors import ExternalError

log = logging.getLogger(__name__)

HOST = "api.telegram.org"
MAX_FILE_BYTES = 50 * 1024 * 1024  # what a bot may upload
THUMB_PX = 320  # Telegram's limit for a thumbnail: a JPEG of at most 320 px and 200 kB
SEND_WAIT_S = 300
CAPTION_MAX = 1024  # of an audio's caption
MESSAGE_MAX = 4096
LYRICS_MESSAGES = 3  # a longer text is cut: nobody reads a wall of messages


class TelegramError(ExternalError):
    """Telegram refused or did not answer (the message is user-facing, Russian)."""


@dataclass(frozen=True)
class SharedBot:
    id: str
    username: str
    token: str = field(repr=False)


_shared: SharedBot | None = None


def clean_token(value: str) -> str:
    token = (value or "").strip()
    try:
        validate_token(token)
    except TokenValidationError:
        raise TelegramError("Это не похоже на ключ бота. Скопируйте его целиком из сообщения @BotFather") from None
    return token


def _proxy() -> str | None:
    """The proxy set for Telegram (`app.outbound`): aiogram goes through it with `aiohttp-socks`."""
    _, url = outbound.proxy_url("telegram")
    return url or None


def make_bot(token: str, wait_s: float = 30) -> Bot:
    """A bot for one call; the caller closes its session (`bot_of`). Tests replace this."""
    return Bot(token, session=AiohttpSession(proxy=_proxy(), timeout=wait_s))


def _explain(e: Exception) -> TelegramError:
    # never str(e) of a network error: it may carry the URL with the token
    if isinstance(e, TelegramUnauthorizedError | TelegramNotFound):
        return TelegramError("Telegram не принял ключ бота — проверьте его или получите новый у @BotFather")
    if isinstance(e, TelegramForbiddenError):
        return TelegramError("Бот не может написать в этот чат: в личном чате нажмите Start, "
                             "в группе или канале проверьте, что бот там есть и ему можно писать")
    if isinstance(e, TelegramConflictError):
        return TelegramError("У бота включён webhook или его опрашивает другая программа — нужен отдельный бот")
    if isinstance(e, TelegramEntityTooLarge):
        return TelegramError("Файл слишком большой для Telegram (боты отправляют до 50 МБ)")
    if isinstance(e, TelegramRetryAfter):
        return TelegramError("Telegram просит подождать — попробуйте через минуту")
    if isinstance(e, TelegramNetworkError | TimeoutError):
        return TelegramError(f"Telegram не отвечает ({type(e).__name__})")
    if isinstance(e, TelegramAPIError):
        return TelegramError(f"Telegram: {e.message}"[:300])
    return TelegramError(f"Не удалось связаться с Telegram ({type(e).__name__})")


@asynccontextmanager
async def bot_of(token: str, wait_s: float = 30) -> AsyncIterator[Bot]:
    """`async with bot_of(token) as bot:` — aiogram's errors come out as `TelegramError`."""
    bot = make_bot(token, wait_s)
    try:
        yield bot
    except TelegramError:
        raise
    except (TelegramAPIError, TimeoutError, OSError) as e:
        raise _explain(e) from None
    finally:
        await bot.session.close()


async def shared_bot() -> SharedBot | None:
    global _shared

    token = get_settings().telegram_bot_token.strip()
    if not token:
        return None
    if _shared is not None and _shared.token == token:
        return _shared
    token = clean_token(token)
    async with bot_of(token) as bot:
        me = await bot.get_me()
    if not me.username:
        raise TelegramError("У бота Telegram не задано имя")
    _shared = SharedBot(str(me.id), me.username, token)
    return _shared


def chat_name(chat: Any) -> str:
    name = " ".join(x for x in (getattr(chat, "first_name", None), getattr(chat, "last_name", None)) if x).strip()
    user = f"@{chat.username}" if getattr(chat, "username", None) else ""
    return " ".join(x for x in (name, user) if x) or str(chat.id)


def thumbnail(cover: bytes | None) -> bytes | None:
    if not cover:
        return None
    try:
        im = Image.open(io.BytesIO(cover)).convert("RGB")
        im.thumbnail((THUMB_PX, THUMB_PX))
        out = io.BytesIO()
        im.save(out, "JPEG", quality=85)
        return out.getvalue()
    except (OSError, ValueError, Image.DecompressionBombError) as e:
        log.info("telegram: no thumbnail: %r", e)
        return None


def _tg_len(text: str) -> int:
    """Telegram measures parsed caption/message length in UTF-16 code units (excluding HTML tags)."""
    return len(text.encode("utf-16-le")) // 2


def _quote(text: str) -> str:
    """A collapsed quote: Telegram shows its first lines and opens the rest on a tap."""
    return f"<blockquote expandable>{html.escape(text, quote=False)}</blockquote>"


def format_service_links(service_links: list[tuple[str, str]] | None) -> tuple[str, str]:
    """Build `(html_line, visible_plain_line)` for compact `Spotify · Яндекс Музыка · …` caption links."""
    items = [(title.strip(), url.strip()) for title, url in (service_links or []) if title.strip() and url.strip()]
    if not items:
        return "", ""
    html_line = " · ".join(
        f'<a href="{html.escape(url, quote=True)}">{html.escape(title, quote=False)}</a>'
        for title, url in items
    )
    plain_line = " · ".join(title for title, _ in items)
    return html_line, plain_line


def lyrics_messages(text: str, *, caption_room: int = CAPTION_MAX) -> tuple[str | None, list[str]]:
    """How a track's text goes with it: (the audio's caption, the messages after it). A text that fits the
    caption's visible UTF-16 budget goes inside the single audio message; a longer one follows as collapsed quotes."""
    text = (text or "").strip()
    if not text:
        return None, []
    if _tg_len(text) <= caption_room:
        return _quote(text), []
    room = MESSAGE_MAX - 16
    chunks: list[str] = []
    cur = ""
    for line in text.splitlines():
        if cur and _tg_len(cur) + _tg_len(line) + 1 > room:
            chunks.append(cur)
            cur = ""
        cur = f"{cur}\n{line}" if cur else line[:room]
    if cur:
        chunks.append(cur)
    if len(chunks) > LYRICS_MESSAGES:
        chunks = chunks[:LYRICS_MESSAGES]
        chunks[-1] += "\n…"
    return None, [_quote(c) for c in chunks]


async def send_audio(token: str, chat_id: str, path: Path, *, filename: str, title: str, performer: str,
                     favorite_data: str, queue_data: str,
                     duration_s: int | None = None, cover: bytes | None = None, lyrics: str | None = None,
                     service_links: list[tuple[str, str]] | None = None,
                     sender_id: int | None = None) -> None:
    thumb = thumbnail(cover)
    markup = InlineKeyboardMarkup(inline_keyboard=[[
        InlineKeyboardButton(text="В очередь", callback_data=queue_data),
        InlineKeyboardButton(text="❤️", callback_data=favorite_data),
    ]])
    chat = int(chat_id) if chat_id.lstrip("-").isdigit() else chat_id
    async with bot_of(token, SEND_WAIT_S) as bot:
        signature_plain = ""
        if sender_id is not None:
            sender = await bot.get_chat(chat_id=sender_id, request_timeout=10)
            if sender.username:
                signature_plain = f"От @{sender.username}"
        header_html_parts: list[str] = []
        header_plain_parts: list[str] = []
        if signature_plain:
            header_html_parts.append(html.escape(signature_plain, quote=False))
            header_plain_parts.append(signature_plain)
        links_html, links_plain = format_service_links(service_links)
        if links_html:
            header_html_parts.append(links_html)
            header_plain_parts.append(links_plain)
        header_html = "\n".join(header_html_parts)
        header_plain = "\n".join(header_plain_parts)
        room = max(0, CAPTION_MAX - (_tg_len(header_plain) + 2 if header_plain else 0))
        lyrics_caption, after = lyrics_messages(lyrics or "", caption_room=room)
        caption = "\n\n".join(part for part in (header_html, lyrics_caption) if part) or None
        sent = await bot.send_audio(
            chat_id=chat,
            audio=FSInputFile(path, filename=filename),
            title=title[:256],
            performer=performer[:256],
            duration=int(duration_s) if duration_s else None,
            thumbnail=BufferedInputFile(thumb, filename="cover.jpg") if thumb else None,
            caption=caption,
            parse_mode="HTML" if caption else None,
            reply_markup=markup,
            request_timeout=SEND_WAIT_S,
        )
        for text in after:
            await bot.send_message(chat_id=chat, text=text, parse_mode="HTML",
                                   reply_to_message_id=getattr(sent, "message_id", None))


@dataclass(frozen=True)
class PlaylistAudioItem:
    path: Path
    filename: str
    title: str
    performer: str
    duration_s: int | None = None
    cover: bytes | None = None


def _tracks_word(n: int) -> str:
    m10, m100 = n % 10, n % 100
    if m10 == 1 and m100 != 11:
        return f"{n} трек"
    if 2 <= m10 <= 4 and not (12 <= m100 <= 14):
        return f"{n} трека"
    return f"{n} треков"


async def send_playlist(
    token: str,
    chat_id: str,
    *,
    name: str,
    total_tracks: int,
    items: list[PlaylistAudioItem] | None = None,
    batches: list[list[PlaylistAudioItem]] | None = None,
    favorite_data: str | None = None,
    queue_data: str | None = None,
    cover: bytes | None = None,
    playlist_url: str | None = None,
    sender_id: int | None = None,
) -> None:
    """Send a playlist or album to Telegram:
    - 0 tracks: cover photo (or text) with link and optional inline buttons.
    - 1 track: single audio with header, link and optional inline buttons.
    - 2..100 tracks: 1..10 audio media-group batches (`<= 10` items each) paced by 1.1s so Telegram never errors with 400/429.
    """
    markup: InlineKeyboardMarkup | None = None
    if queue_data and favorite_data:
        markup = InlineKeyboardMarkup(inline_keyboard=[[
            InlineKeyboardButton(text="В очередь", callback_data=queue_data),
            InlineKeyboardButton(text="❤️", callback_data=favorite_data),
        ]])
    elif playlist_url:
        markup = InlineKeyboardMarkup(inline_keyboard=[[
            InlineKeyboardButton(text="Открыть в HomeMusic", url=playlist_url),
        ]])

    resolved_batches: list[list[PlaylistAudioItem]]
    if batches is not None:
        resolved_batches = [b for b in batches if b]
    elif items:
        resolved_batches = [items[i : i + 10] for i in range(0, len(items), 10)]
    else:
        resolved_batches = []

    chat = int(chat_id) if chat_id.lstrip("-").isdigit() else chat_id
    async with bot_of(token, SEND_WAIT_S) as bot:
        signature_plain = ""
        if sender_id is not None:
            sender = await bot.get_chat(chat_id=sender_id, request_timeout=10)
            if sender.username:
                signature_plain = f"От @{sender.username}"

        escaped_name = html.escape(name[:200], quote=False)
        title_line = f"<b>{escaped_name}</b>"
        if total_tracks > 0:
            title_line += f" · {_tracks_word(total_tracks)}"
        parts = [title_line]
        if signature_plain:
            parts.append(html.escape(signature_plain, quote=False))
        if playlist_url:
            parts.append(f'<a href="{html.escape(playlist_url, quote=True)}">Открыть в HomeMusic</a>')
        caption = "\n".join(parts)

        if not resolved_batches:
            if cover:
                await bot.send_photo(
                    chat_id=chat,
                    photo=BufferedInputFile(cover, filename="collection.jpg"),
                    caption=caption,
                    parse_mode="HTML",
                    reply_markup=markup,
                    request_timeout=SEND_WAIT_S,
                )
            else:
                await bot.send_message(
                    chat_id=chat,
                    text=caption,
                    parse_mode="HTML",
                    reply_markup=markup,
                    disable_web_page_preview=True,
                )
            return

        total_batches = len(resolved_batches)
        for batch_idx, batch in enumerate(resolved_batches):
            if batch_idx > 0:
                await asyncio.sleep(1.1)

            if total_batches == 1:
                batch_caption = caption
            elif batch_idx == 0:
                batch_caption = f"{caption}\nЧасть 1/{total_batches}"
            else:
                batch_caption = f"<b>{escaped_name}</b> · Часть {batch_idx + 1}/{total_batches}"

            if len(batch) == 1:
                item = batch[0]
                thumb = thumbnail(item.cover)
                await bot.send_audio(
                    chat_id=chat,
                    audio=FSInputFile(item.path, filename=item.filename),
                    title=item.title[:256],
                    performer=item.performer[:256],
                    duration=int(item.duration_s) if item.duration_s else None,
                    thumbnail=BufferedInputFile(thumb, filename="cover.jpg") if thumb else None,
                    caption=batch_caption,
                    parse_mode="HTML",
                    reply_markup=markup if batch_idx == total_batches - 1 else None,
                    request_timeout=SEND_WAIT_S,
                )
                continue

            media: list[InputMediaAudio] = []
            last_idx = len(batch) - 1
            for idx, item in enumerate(batch):
                thumb = thumbnail(item.cover)
                media.append(InputMediaAudio(
                    media=FSInputFile(item.path, filename=item.filename),
                    title=item.title[:256],
                    performer=item.performer[:256],
                    duration=int(item.duration_s) if item.duration_s else None,
                    thumbnail=BufferedInputFile(thumb, filename="cover.jpg") if thumb else None,
                    caption=batch_caption if idx == last_idx else None,
                    parse_mode="HTML" if idx == last_idx else None,
                ))
            await bot.send_media_group(chat_id=chat, media=media, request_timeout=SEND_WAIT_S)
