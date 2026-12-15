"""The name of a «Микс дня»: asked of the language model by the day, the time and the songs, else the plain one of
the day of the week."""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime
from typing import Any

import openai

from app import host_guard
from app.ai import llm
from app.db import session_scope
from app.errors import EXTERNAL_ERRORS
from app.mixes import sources
from app.mixes.candidates import Cand
from app.models.accounts import AiUsage

log = logging.getLogger(__name__)


WEEKDAYS = ["понедельник", "вторник", "среда", "четверг", "пятница", "суббота", "воскресенье"]


WEEKDAYS_ACC = ["понедельник", "вторник", "среду", "четверг", "пятницу", "субботу", "воскресенье"]


NAME_TOOL = {
    "type": "object",
    "properties": {
        "title": {"type": "string", "description": "Название микса по-русски, 2–6 слов, без кавычек и эмодзи"},
        "description": {"type": "string", "description": "Одно предложение по-русски: что в миксе, до 150 символов"},
    },
    "required": ["title", "description"],
}


def time_of_day(h: int) -> str:
    return "утро" if 5 <= h < 12 else "день" if 12 <= h < 17 else "вечер" if 17 <= h < 23 else "ночь"


def fallback_name(local: datetime, songs: list[Cand]) -> tuple[str, str]:
    artists = list(dict.fromkeys(c.track.artist for c in songs if c.track.artist))[:3]
    fam = sum(c.familiar for c in songs)
    desc = f"{', '.join(artists)} и другие: {fam} знакомых и {len(songs) - fam} новых песен" if artists else ""
    return f"Микс дня · {WEEKDAYS[local.weekday()]}", desc


NAME_BUDGETS = (300, 2048, 4096)  # tokens for the name: enough for a plain model, then for one that reasons


async def name_mix(user_id: int, songs: list[Cand], local: datetime, stats: dict[str, Any]) -> tuple[str, str]:
    """A daylist-like name by an LLM from the songs' tags (Last.fm), the weekday and the time; no AI — a template."""

    title, desc = fallback_name(local, songs)
    if not llm.configured():
        return title, desc
    if host_guard.paused():
        log.info("mix name: host busy (%s) — using template name", host_guard.snapshot().state)
        return title, desc
    counts: dict[str, int] = {}
    for c in songs:
        counts[c.track.artist] = counts.get(c.track.artist, 0) + 1
    top = [a for a, _ in sorted(counts.items(), key=lambda x: -x[1])][:6]
    tags: list[str] = []
    if await sources.lastfm_configured():
        try:
            for row in await asyncio.gather(*(sources.lastfm_artist_tags(a) for a in top[:5])):
                tags += row
        except sources.SourceDown as e:
            log.info("mix name: tags: %s", e)
    tags = [t for t, _ in sorted({t.lower(): tags.count(t) for t in tags}.items(), key=lambda x: -x[1])][:10]
    fam = sum(c.familiar for c in songs)
    prompt = (f"День: {WEEKDAYS[local.weekday()]}, время: {time_of_day(local.hour)}.\n"
              f"Исполнители: {', '.join(top)}.\nТеги Last.fm: {', '.join(tags) or 'нет'}.\n"
              f"Знакомых песен {fam}, новых {len(songs) - fam}.")
    if host_guard.paused():
        log.info("mix name: host became busy (%s) — using template name", host_guard.snapshot().state)
        return title, desc
    try:
        async with llm.LLMClient() as client:
            usage = llm.LLMUsage()
            # a name is two lines, but a reasoning model thinks out of the same budget: cut off, it is asked again
            # with more room rather than the mix being left with the plain name
            for budget in NAME_BUDGETS:
                try:
                    out, used = await client.call_tool(
                        system=("Ты придумываешь название ежедневному музыкальному миксу в духе Spotify daylist: жанр "
                                "или настроение + день недели или время суток, например «Ночной русский пост-панк на "
                                f"{WEEKDAYS_ACC[4]}». По-русски, живо, без кавычек и эмодзи."),
                        user_content=prompt, tool_name="mix_name", tool_description="Название и описание микса дня",
                        parameters=NAME_TOOL, max_tokens=budget)
                except llm.LLMTruncatedError as e:
                    usage += e.usage
                    if budget == NAME_BUDGETS[-1]:
                        raise
                    log.info("mix name: the answer was cut off at %s tokens, asking again with more", budget)
                    continue
                usage += used
                break
    except (openai.OpenAIError, *EXTERNAL_ERRORS, ValueError) as e:
        log.info("mix name: llm failed: %r", e)
        return title, desc

    async with session_scope() as s:
        s.add(AiUsage(user_id=user_id, kind="mix", tokens_in=usage.tokens_in, tokens_out=usage.tokens_out,
                      cost_usd=usage.cost_usd))
    stats["name_cost_usd"] = usage.cost_usd
    t, d = str(out.get("title") or "").strip()[:120], str(out.get("description") or "").strip()[:300]
    return (t or title), (d or desc)
