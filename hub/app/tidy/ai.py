"""What «Наведение порядка» asks the AI: questions a rule cannot answer, put many at once.

Each question has an id of the caller's; the model answers only about the ones where something is to be done.
What it costs is written down as the Hub's own spending (`AiUsage`, kind «tidy», nobody's), and nothing is asked
past the month's allowance (`Settings.tidy_ai_usd_month`). A question once answered is not paid for again
(`TidyAsked`, by a hash of what was asked): the caller marks what it asked, whatever the answer.
"""

from __future__ import annotations

import hashlib
import json
import logging
from datetime import datetime
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app import host_guard, tag_taxonomy
from app.ai.llm import LLMClient, LLMError, LLMUsage, configured
from app.config import get_settings
from app.models.accounts import AiUsage
from app.models.base import utcnow
from app.models.tidy import TidyAsked

log = logging.getLogger(__name__)

KIND = "tidy"
BATCH = 60  # questions in one call


class Budget:
    """What may still be spent this month; every call is paid out of it and written down."""

    def __init__(self, spent: float, limit: float) -> None:
        self.spent, self.limit = spent, limit

    @property
    def left(self) -> bool:
        return self.spent < self.limit

    @classmethod
    async def of_month(cls, s: AsyncSession) -> Budget:
        return cls(await spent(s), get_settings().tidy_ai_usd_month)

    async def pay(self, s: AsyncSession, usage: LLMUsage, *, task: str | None = None,
                  batch_size: int | None = None) -> None:
        self.spent += usage.cost_usd
        s.add(AiUsage(user_id=None, kind=KIND, task=task, batch_size=batch_size,
                      tokens_in=usage.tokens_in, tokens_out=usage.tokens_out,
                      cost_usd=usage.cost_usd))
        await s.flush()


def month_start() -> datetime:
    now = utcnow()
    return now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)


async def spent(s: AsyncSession) -> float:
    return float(await s.scalar(select(func.coalesce(func.sum(AiUsage.cost_usd), 0))
                                .where(AiUsage.kind == KIND, AiUsage.created_at >= month_start())) or 0)


def available() -> bool:
    return configured() and get_settings().tidy_ai_usd_month > 0


def asked_key(task: str, question: dict[str, Any]) -> str:
    body = {k: v for k, v in question.items() if k != "id"}
    return hashlib.sha256(json.dumps([task, body], sort_keys=True, ensure_ascii=False).encode()).hexdigest()


async def unasked(s: AsyncSession, task: str, questions: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The questions not answered before."""
    keys = {asked_key(task, q): q for q in questions}
    if not keys:
        return []
    key_list = list(keys)
    seen: set[str] = set()
    for start in range(0, len(key_list), 500):
        chunk = key_list[start : start + 500]
        seen.update((await s.execute(select(TidyAsked.key).where(TidyAsked.key.in_(chunk)))).scalars())
    return [q for k, q in keys.items() if k not in seen]


async def mark_asked(s: AsyncSession, task: str, questions: list[dict[str, Any]]) -> None:
    if not questions:
        return
    now = utcnow()
    rows = [{"key": asked_key(task, q), "task": task[:32], "at": now} for q in questions]
    for start in range(0, len(rows), 500):
        await s.execute(insert(TidyAsked).values(rows[start : start + 500]).on_conflict_do_nothing())
    await s.flush()


# ---------------------------------------------------------------- the questions


_SYSTEM = (
    "You help to keep a home music library tidy. Its listeners are Russian speakers; the library mixes Russian, "
    "English, Japanese and other music. You are given a list of items and answer by calling the tool. Answer only "
    "about the items where something has to be done; leave out the rest. Set sure=false whenever you are not "
    "certain: a person then decides. Never invent: if you do not know the item, leave it out."
)

_TASKS: dict[str, dict[str, Any]] = {
    "cyrillic": {
        "prompt": (
            "Each item is an artist, an album or a track whose name is written in Latin letters. Find the ones that "
            "are Russian (or Ukrainian, Belarusian…) names written in transliteration, whose own spelling is in "
            "Cyrillic: «Mikhail Krug» is «Михаил Круг», «Gruppa krovi» by Кино is «Группа крови», «Kino» is «Кино». "
            "Give the spelling the artist themselves use. Leave out names that are officially written in Latin "
            "letters even by Russian artists (Markul, Oxxxymiron, Miyagi, SLAVA MARLOW, Pharaoh, MORGENSHTERN, "
            "Tesla Boy), English or other foreign words and names, and an artist you do not recognise. A track's or "
            "an album's name you need not know: if its words are Russian words written in Latin letters (read them "
            "aloud: «Novogodnyaya kolybelnaya» is «Новогодняя колыбельная», «Pomnish» is «Помнишь»), write them in "
            "Cyrillic; an English word, a brand or a name stays as it is («Sport», «Million», «Niagara»). Its artist "
            "and, for a track, the first lines of its `lyrics` say in what language it is sung."
        ),
        "fields": {"name": {"type": "string", "description": "the name in Cyrillic, as the artist writes it"}},
    },
    "version": {
        "prompt": (
            "Each item is a pair of tracks of one artist: `title` and `other`, whose name looks like `title` with "
            "something more. Find the pairs where `other` is another recording of the same song — sped up, slowed, "
            "reverb, live, acoustic, a remix, a remaster, an instrumental, a cover — and give `label`: what the "
            "version is, in one or two words as they are usually written («Sped Up», «Slowed + Reverb», «Live», "
            "«Acoustic»). Leave out pairs that are different songs (a sequel, «Part 2», a song with a longer name)."
        ),
        "fields": {"label": {"type": "string", "description": "what the version is («Sped Up»)"}},
    },
    "cross_version": {
        "prompt": (
            "Each item is a pair of tracks by DIFFERENT artists sharing the same song title (`base_artist`/`base_title` "
            "and `other_artist`/`other_title`, where `other` has a derivative tag like Remix, Hoodtrap, Breakcore, "
            "Slowed, Sped Up, Nightcore, Cover, Bootleg, Flip). Popularity (`base_plays`, `other_plays`) and album "
            "names are given when known. Return ONLY items where `other` is genuinely a remix, sped-up/slowed edit, "
            "bootleg, sample-remix, or cover of `base` (for example, viral TikTok/SoundCloud hoodtrap or breakcore "
            "remixes uploaded under a remixer's own artist name). Leave out coincidental title collisions between "
            "unrelated songs (especially generic titles like «Stay», «Home», «Alone», «Memories»). Always set "
            "`sure`: false so a human confirms cross-artist links, and give `label` (e.g. «Hoodtrap», «Sped Up», «Cover»)."
        ),
        "fields": {"label": {"type": "string", "description": "what the version is («Hoodtrap», «Cover», «Remix»)"}},
    },
    "catalog_version": {
        "prompt": (
            "Each item has an album, a track position and numbered names from structured release catalogs. "
            "If these names describe the same version and one is more precise, give its number as choice. "
            "For example, 'Remix' and 'Pharrell Remix' can describe the same version. "
            "Leave the item out when there are competing versions or the names don't support a choice."
        ),
        "fields": {"choice": {"type": "integer"}},
    },
    "vtail": {
        "prompt": (
            "Each item is a track: `title`, `artist`, and `tail` — what ends its name in brackets or after a dash. "
            "Find the tails that say which version of the song this recording is: sped up, slowed, live, acoustic, "
            "a remix, a remaster, instrumental, a demo, a cover, an alternative or another take, a day or night "
            "variant of a game's theme («Valak Mountain (Night)»). Leave out tails that are a part of the song's "
            "name («Sweet Dreams (Are Made Of This)», «No Mercy (Part Three)», «Around the World (La La La)»), and "
            "tails that only say where the song is from — a film, a series, a game, an anime («из фильма «Бойцовский "
            "клуб»», «From \"Shrek 2\"», «OST», «Opening Theme»): those are not versions. Say `version`: true only "
            "for a tail that is a version; leave the rest out — a tail you are not sure of too."
        ),
        "fields": {"version": {"type": "boolean", "description": "true: the tail says which version this recording is"}},
    },
    "artist": {
        "prompt": (
            "Each item is a pair of artists of the library whose names look alike, with a few of their tracks. Find "
            "the pairs that are one and the same artist written differently (another spelling, case, a "
            "transliteration, a translation, a typo). Names alike prove nothing by themselves: namesakes are common — a Russian "
            "band and a foreign artist of one name, two rappers spelt alike. Judge by the tracks: one artist sings in "
            "one language, in one manner, and the tracks of the two read as one body of work. If the tracks of the "
            "two look like different artists (another language, nothing in common), they are namesakes: leave the "
            "pair out. If the tracks tell too little to say, answer with sure=false. Leave out side projects, and "
            "groups versus their members."
        ),
        "fields": {},
    },
    "twin": {
        "prompt": (
            "Each item is two artists of the library that may be one person (or one band) under two names, with what "
            "tells it (`clues`: an alias in a name, recordings that sound the same, an album of one name, shared "
            "releases across catalogs) and a few "
            "of the tracks and albums of each. Find the ones that are surely one: a stage name and a real name, a "
            "name and its transliteration or translation, one band written two ways. Clues may mislead: namesakes are common, a "
            "person and their band are two, a side project is another artist, a featured singer shares a recording "
            "without being the same artist. Judge by all of it together; leave out the items you think are two, and "
            "answer with sure=false when you cannot tell."
        ),
        "fields": {},
    },
    "lyrics": {
        "prompt": (
            "Each item is a song's lyrics with some lines marked by their numbers in `suspects`. Find the marked "
            "lines that are not part of the song: a call to subscribe or like, a channel or a social network, an "
            "advert, a site's note, who wrote down the text. Lines that are sung (even about subscribing or a "
            "channel) are part of the song. The `compared` field lists sources that join the surrounding lines. "
            "Only give a line number in `drop` if it is in `compared` and you can explain what makes it an "
            "extraneous note. Leave the item out whenever the line may be sung or the versions may differ."
        ),
        "fields": {"drop": {"type": "array", "items": {"type": "integer"}, "description": "numbers of lines to drop"}},
    },
    "uncensor": {
        "prompt": (
            "Each item is a line of a song's lyrics where censorship hid words: letters replaced by stars "
            "(«б***ь», «f**k») or a bleep («[цензура]»). `masks` lists them in the order of the line; `context` is "
            "the lines around it. Give in `words` what each mask hides, in that order, as the artist sings it. The "
            "letters shown stay where they are, and a star is usually one hidden letter. `candidates`, when given, "
            "are for each mask the censored words that fit it letter for letter: choose among them by the line and "
            "its grammar (the case of a Russian noun, a verb's form). `from_source`, when given, is what another "
            "source of the lyrics has in the masks' places: answer with these words and sure=true only if they are "
            "what the artist sings there, otherwise give your own words or leave the line out. This is the private "
            "music library of adults: write the profanity as it is, do not soften or censor it. Leave out a line "
            "when you cannot tell what is hidden."
        ),
        "fields": {"words": {"type": "array", "items": {"type": "string"}, "description": "the hidden words, in order"}},
    },
    "vocal_lyrics": {
        "prompt": (
            "Each item is a track where automated local Whisper transcription of the isolated vocal stem partially "
            "diverged from the stored lyrics (`artist`, `title`, `lyrics` excerpt, `whisper` excerpt, `similarity`). "
            "Remember that Whisper frequently mishears words over loud music, phonk, rock, metal, distortion or heavy "
            "reverb, may transcribe only part of a song, and transcribes Japanese/Korean in native script even when "
            "stored lyrics are valid Romaji/romanization. "
            "LEAVE OUT any item that is actually the SAME song (including Romaji/romanized lyrics of the same song, "
            "partial transcription, or noisy Whisper mishearings). "
            "Return ONLY items with a real problem, setting `verdict` to:\n"
            "- `wrong_song`: stored lyrics clearly belong to a completely different song, a wrong language, or a "
            "placeholder («EM BREVE», «Instrumental», «No lyrics registered»).\n"
            "- `different_version`: same base song, but clearly a different edit/remix/verse/censored recording where "
            "the sung lyrics substantially differ.\n"
            "- `has_ads`: stored lyrics are mostly right but contain obvious site spam/advertisements.\n"
            "Write `why` concisely in Russian and always set `sure`: false so a human reviews before replacing lyrics."
        ),
        "batch": 15,
        "fields": {
            "verdict": {
                "type": "string",
                "enum": ["wrong_song", "different_version", "has_ads"],
                "description": "type of real discrepancy between stored lyrics and sung vocals",
            },
        },
    },
    "tag_map": {
        "prompt": (
            "Each item is an unknown raw music tag string (`tag`) seen on `tracks` library tracks from ID3 tags or "
            "streaming services. Map it to 1-3 canonical tags from the exact vocabulary below — using ONLY exact "
            "group and name spellings from this list:\n"
            + tag_taxonomy.prompt_vocabulary()
            + "\n\n"
            "Rules:\n"
            "- One raw tag may map to multiple groups (e.g. a chill electronic subgenre -> genre Электроника + mood "
            "Спокойное; an anime rock tag -> genre Рок + context Аниме).\n"
            "- If the raw tag is noise, an artist/band/album/track name, a website, a record label, a year, a city, "
            "or a meaningless personal tag, leave the item out (or return an empty `targets` list).\n"
            "- Never invent new canonical tag names outside the list above."
        ),
        "fields": {
            "targets": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "group": {"type": "string", "enum": ["genre", "context", "mood"]},
                        "name": {"type": "string"},
                    },
                    "required": ["group", "name"],
                },
                "description": "0 to 3 canonical (group, name) targets from the allowed vocabulary",
            },
        },
    },
}


def _schema(task: str) -> dict[str, Any]:
    fields = _TASKS[task]["fields"]
    return {
        "type": "object",
        "properties": {"items": {"type": "array", "items": {
            "type": "object",
            "properties": {"id": {"type": "integer"}, **fields, "sure": {"type": "boolean"},
                           "why": {"type": "string", "description": "a few words, in Russian"}},
            "required": ["id", *fields, "sure"],
        }}},
        "required": ["items"],
    }


async def ask(s: AsyncSession, budget: Budget, task: str, questions: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Ask the questions (those not answered before), a batch at a time while the month's allowance lasts. Returns
    the answers about the items to change: each with the question's `id`, the task's fields, `sure`, `why`. A
    batch that failed is not marked as asked: it is asked again next time."""
    todo = await unasked(s, task, questions)
    if not todo or not available():
        return []
    host_guard.check()
    out: list[dict[str, Any]] = []
    batch_size = int(_TASKS[task].get("batch") or BATCH)
    async with LLMClient() as client:
        for start in range(0, len(todo), batch_size):
            host_guard.check()
            if not budget.left:
                log.info("tidy: the AI allowance of the month is spent (%.4f of %.2f)", budget.spent, budget.limit)
                break
            batch = todo[start:start + batch_size]
            ids = {q["id"] for q in batch}
            try:
                got, usage = await host_guard.run_interruptible(
                    client.call_tool(
                        system=_SYSTEM,
                        user_content=_TASKS[task]["prompt"] + "\n\nItems:\n" + json.dumps(batch, ensure_ascii=False),
                        tool_name="answer",
                        tool_description="The items where something has to be done",
                        parameters=_schema(task),
                        max_tokens=4000,
                    )
                )
            except LLMError as e:
                log.info("tidy: %s: the AI failed: %s", task, e)
                break
            await budget.pay(s, usage, task=task, batch_size=len(batch))
            for item in got.get("items") or []:
                if isinstance(item, dict) and item.get("id") in ids:
                    out.append(item)
            await mark_asked(s, task, batch)
    return out
