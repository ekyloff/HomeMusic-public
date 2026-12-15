"""Translating lyrics, line for line, into the language a listener asks for.

Powered solely by the Hub's configured LLM (`LLM_*` in .env — local Ollama or cloud model: it understands song
structure, imagery, and slang). A song's lines repeat, so only the unique ones are sent; the result is verified
line for line. What language a text is in is told by its letters (`detect`) — a song already in the listener's
language is not sent anywhere.
"""

from __future__ import annotations

import logging
import re
import unicodedata

import openai

from app.ai import gpu_arbiter
from app.ai import llm as ai_llm
from app.errors import ExternalError

log = logging.getLogger(__name__)

# code -> (the name shown, the name a model is told)
LANGS: dict[str, tuple[str, str]] = {
    "ru": ("Русский", "Russian"), "en": ("English", "English"), "uk": ("Українська", "Ukrainian"),
    "be": ("Беларуская", "Belarusian"), "kk": ("Қазақша", "Kazakh"), "de": ("Deutsch", "German"),
    "fr": ("Français", "French"), "es": ("Español", "Spanish"), "it": ("Italiano", "Italian"),
    "pt": ("Português", "Portuguese"), "pl": ("Polski", "Polish"), "tr": ("Türkçe", "Turkish"),
    "ja": ("日本語", "Japanese"), "ko": ("한국어", "Korean"), "zh": ("中文", "Chinese (Simplified)"),
}
PROVIDERS = ("llm",)
TITLES = {"llm": "ИИ Хаба"}
LEGACY_TITLES = {"google": "Google Translate", "mymemory": "MyMemory"}

PROMPT_VERSION = 2
LLM_BATCH = 80  # send the whole song in one request for full context; halves automatically on miscount

_EN = frozenset("the and you that for with are this have not but what all your from they will one when there can "
                "love know just like don't it's i'm me my we be to of in is on so no oh".split())
_WORD = re.compile(r"[^\W\d_]+(?:'[^\W\d_]+)?")
_VOCALIZATIONS = frozenset(
    "oh ooh oooh ooooh ah aah aaah uh uhh huh yeah yea yay hey yo woah whoa la na da ba ha mm mmm hm hmm "
    "ay ayy ayyy skrrt brr eh ey oho aha o a i ya ye".split()
)
_CYR_TARGETS = frozenset(("ru", "uk", "be", "kk"))
_CYR_RE = re.compile(r"[\u0400-\u04FF]")
_FOREIGN_SCRIPT_RE = re.compile(r"[A-Za-z\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]")
_CJK_RE = re.compile(r"[\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]")


class TranslateError(ExternalError):
    """A translator failed (the message is user-facing, Russian)."""


def detect(text: str) -> str | None:
    """The language of a text by its letters: ja / ko / zh / ru / uk / en, or None when it cannot be told (a Latin
    text that is not English: French, Spanish, romaji...). A few foreign lines in a song do not change it."""
    counts = {"kana": 0, "hangul": 0, "han": 0, "cyr": 0, "latin": 0}
    for ch in text:
        if not ch.isalpha():
            continue
        o = ord(ch)
        if 0x3040 <= o <= 0x30FF or 0x31F0 <= o <= 0x31FF or 0xFF66 <= o <= 0xFF9D:
            counts["kana"] += 1
        elif 0xAC00 <= o <= 0xD7AF or 0x1100 <= o <= 0x11FF:
            counts["hangul"] += 1
        elif 0x4E00 <= o <= 0x9FFF or 0x3400 <= o <= 0x4DBF:
            counts["han"] += 1
        elif 0x0400 <= o <= 0x04FF:
            counts["cyr"] += 1
        elif "LATIN" in unicodedata.name(ch, ""):
            counts["latin"] += 1
    total = sum(counts.values())
    if not total:
        return None
    # Japanese is written with Chinese characters too: some kana among them is enough
    if counts["kana"] >= 0.08 * total:
        return "ja"
    top = max(counts, key=lambda k: counts[k])
    if counts[top] < 0.6 * total:
        return None
    if top == "hangul":
        return "ko"
    if top == "han":
        return "zh"
    if top == "cyr":
        return "uk" if sum(text.count(c) for c in "іїєґІЇЄҐ") >= 3 else "ru"
    if top == "latin":
        words = [w.lower() for w in _WORD.findall(text)]
        known = sum(1 for w in words if w in _EN)
        return "en" if words and known >= 0.18 * len(words) else None
    return None


LANG_SHARE = 0.15  # of a song's lines: less is a borrowed phrase, not a language of the song
LANG_LINES = 3


def languages(text: str) -> list[str]:
    """Every language a song is sung in, the main one first: a Japanese song with English verses is both. A line
    is told by its letters; the Latin lines together are English or (other languages are not told) nothing."""
    lines = [x for x in text.splitlines() if any(ch.isalpha() for ch in x)]
    if not lines:
        return []
    kinds: dict[str, list[str]] = {}
    for line in lines:
        c = {"kana": 0, "hangul": 0, "han": 0, "cyr": 0, "latin": 0}
        for ch in line:
            if not ch.isalpha():
                continue
            o = ord(ch)
            if 0x3040 <= o <= 0x30FF or 0x31F0 <= o <= 0x31FF or 0xFF66 <= o <= 0xFF9D:
                c["kana"] += 1
            elif 0xAC00 <= o <= 0xD7AF or 0x1100 <= o <= 0x11FF:
                c["hangul"] += 1
            elif 0x4E00 <= o <= 0x9FFF or 0x3400 <= o <= 0x4DBF:
                c["han"] += 1
            elif 0x0400 <= o <= 0x04FF:
                c["cyr"] += 1
            elif "a" <= ch.lower() <= "z" or "LATIN" in unicodedata.name(ch, ""):
                c["latin"] += 1
        top = "kana" if c["kana"] else max(c, key=lambda k: c[k])
        if c[top]:
            kinds.setdefault(top, []).append(line)
    if "kana" in kinds and "han" in kinds:  # lines of kanji alone, in a Japanese song, are Japanese
        kinds["kana"] += kinds.pop("han")
    found: list[tuple[int, str]] = []
    for kind, got in kinds.items():
        if len(got) < LANG_LINES or len(got) < LANG_SHARE * len(lines):
            continue
        joined = "\n".join(got)
        if kind == "kana":
            code: str | None = "ja"
        elif kind == "hangul":
            code = "ko"
        elif kind == "han":
            code = "zh"
        elif kind == "cyr":
            code = "uk" if sum(joined.count(ch) for ch in "іїєґІЇЄҐ") >= 3 else "ru"
        else:
            words = [w.lower() for w in _WORD.findall(joined)]
            code = "en" if words and sum(1 for w in words if w in _EN) >= 0.18 * len(words) else None
        if code:
            found.append((len(got), code))
    return [code for _, code in sorted(found, reverse=True)]


def active_model() -> str:
    """Configured model id for lyrics translation (empty if LLM is not configured)."""
    if not ai_llm.lyrics_configured():
        return ""
    return ai_llm.lyrics_config()[2]


def _same_shape(got: list[str] | None, want: int) -> bool:
    return isinstance(got, list) and len(got) == want and all(isinstance(x, str) for x in got)


def _norm_words(line: str) -> list[str]:
    return [w.lower() for w in _WORD.findall(line)]


def _norm_compare(line: str) -> str:
    return "".join(ch.lower() for ch in line if unicodedata.category(ch)[0] not in ("P", "Z", "S"))


def _needs_retranslate(src: str, dst: str, target: str) -> bool:
    """True when `dst` looks like a foreign sentence accidentally left untranslated."""
    if target not in _CYR_TARGETS:
        return False
    if _CYR_RE.search(dst):
        return False
    if not _FOREIGN_SCRIPT_RE.search(src):
        return False
    src_norm = _norm_compare(src)
    dst_norm = _norm_compare(dst)
    if not dst_norm:
        return True
    # CJK scripts have no spaces between words, so `_WORD.findall` collapses whole lines into 1 token.
    if _CJK_RE.search(src) and len(src_norm) >= 2 and src_norm == dst_norm:
        return True
    src_words = [w for w in _norm_words(src) if w not in _VOCALIZATIONS]
    if len(src_words) < 3:
        return False
    dst_words = _norm_words(dst)
    if not dst_words:
        return True
    if " ".join(src_words) == " ".join(w for w in dst_words if w not in _VOCALIZATIONS):
        return True
    overlap = sum(1 for w in src_words if w in set(dst_words))
    return overlap >= 0.75 * len(src_words)


def strip_untranslated(src_lines: list[str], dst_lines: list[str], target: str, *, edited: set[int] | frozenset[int] = frozenset()) -> list[str]:
    """Blank out untranslated copies of foreign lines returned by the LLM, preserving manual edits."""
    return [
        "" if i not in edited and _needs_retranslate(src, dst, target) else dst
        for i, (src, dst) in enumerate(zip(src_lines, dst_lines, strict=True))
    ]


SYSTEM = """You are a skilled literary translator adapting song lyrics into natural, idiomatic {language}.
You are given numbered lines of a song. Translate EVERY line into {language}:
- convey the real meaning, emotion, imagery, metaphors, slang and profanity naturally — never censor or soften harsh words, and never produce stiff word-for-word calques;
- keep grammatical gender, speaker perspective and formal/informal address consistent across the whole song;
- preserve exact 1-to-1 line alignment in the same order: never merge, split, drop or add lines;
- translate every foreign line fully — do NOT leave English or foreign sentences untranslated;
- keep a line unchanged ONLY if it is already in {language}, a proper name, or a pure vocalization/interjection («la la la», «oh», «yeah», «ooh», «na na»);
- no explanations, no transliteration, no quotes or line numbers inside the strings.
Answer with JSON only: {{"lines": ["...", "..."]}} — strictly as many strings as there are numbered lines."""

FIX_SYSTEM = """You translate missed song lyric lines into natural, idiomatic {language}.
These lines were accidentally left untranslated in a previous pass. Translate EVERY numbered line into {language}
naturally (preserving slang, emotion and profanity, no literal calques).
Keep exact 1-to-1 order and count. Answer with JSON only: {{"lines": ["...", "..."]}}."""


async def llm(lines: list[str], target: str, *, artist: str = "", title: str = "") -> list[str]:
    """Translate `lines` with the dedicated lyrics LLM (`LYRICS_LLM_*` or fallback `LLM_*`), sending the whole song
    at once whenever possible for full context. Automatically retries lines accidentally left untranslated."""
    if not ai_llm.lyrics_configured():
        raise TranslateError("ИИ для перевода не настроен (LYRICS_LLM_* или LLM_* в .env)")
    base_url, api_key, model, timeout_s = ai_llm.lyrics_config()
    language = LANGS[target][1]
    out: list[str] = []
    try:
        async with ai_llm.LLMClient(base_url=base_url, api_key=api_key, model=model, timeout_s=timeout_s) as client:
            local = ai_llm.is_local(client.base_url)
            extra: dict[str, object] | None = {"reasoning_effort": "none", "temperature": 0.25} if local else None

            async def _call(system_prompt: str, user_prompt: str, want: int, max_tokens: int) -> list[str] | None:
                async with gpu_arbiter.for_ollama(client.base_url, client.model):
                    resp = await client._client.chat.completions.create(
                        model=client.model,
                        extra_body=extra,
                        **ai_llm.completion_limit(client.base_url, max_tokens),
                        response_format={"type": "json_object"},
                        messages=[
                            {"role": "system", "content": system_prompt},
                            {"role": "user", "content": user_prompt},
                        ],
                    )
                got = (ai_llm.extract_json_object(resp.choices[0].message.content or "") or {}).get("lines")
                if _same_shape(got, want) and all(x.strip() for x in got):
                    return [re.sub(r"^\d+\.\s*", "", x).strip() for x in got]
                return None

            async def _fix_missed(batch: list[str], translated: list[str]) -> list[str]:
                missed = [i for i, (s, d) in enumerate(zip(batch, translated, strict=True)) if _needs_retranslate(s, d, target)]
                if not missed:
                    return translated
                user = (
                    f"Song: {artist} — {title}\n"
                    f"Translate these {len(missed)} missed lines into {language}:\n"
                    + "\n".join(f"{k + 1}. {batch[idx]}" for k, idx in enumerate(missed))
                )
                fixed = await _call(FIX_SYSTEM.format(language=language), user, len(missed), max(1500, len(missed) * 90))
                if fixed is None:
                    return translated
                merged = list(translated)
                for idx, line in zip(missed, fixed, strict=True):
                    if line.strip():
                        merged[idx] = line
                return merged

            async def ask(start: int, count: int) -> list[str]:
                """`count` lines from `start`, translated. An answer that is not line for line with them — a
                wrong number of lines, a line left empty — is asked for once more; still wrong, the lines are
                halved and each half asked for on its own, down to a single line."""
                batch = lines[start:start + count]
                before = "\n".join(lines[max(0, start - 6):start])
                user = (
                    f"Song: {artist} — {title}\n"
                    + (f"Previous lines (for context only, do not translate them):\n{before}\n\n" if before else "")
                    + f"Translate these {len(batch)} lines into {language}:\n"
                    + "\n".join(f"{i + 1}. {x}" for i, x in enumerate(batch))
                )
                budget = max(4000, len(batch) * 90)
                for _ in range(2):
                    got = await _call(SYSTEM.format(language=language), user, len(batch), budget)
                    if got is not None:
                        return await _fix_missed(batch, got)
                if count == 1:
                    async with gpu_arbiter.for_ollama(client.base_url, client.model):
                        resp = await client._client.chat.completions.create(
                            model=client.model,
                            extra_body=extra,
                            **ai_llm.completion_limit(client.base_url, 600),
                            response_format={"type": "json_object"},
                            messages=[
                                {"role": "system", "content": SYSTEM.format(language=language)},
                                {"role": "user", "content": user},
                            ],
                        )
                    raw = (ai_llm.extract_json_object(resp.choices[0].message.content or "") or {}).get("lines")
                    if isinstance(raw, list) and _same_shape(raw, 1):
                        return [re.sub(r"^\d+\.\s*", "", raw[0]).strip() or batch[0]]
                    raise TranslateError("ИИ вернул не столько строк, сколько в тексте")
                half = count // 2
                log.info("lyrics: the model miscounted %d lines, asking for them in halves", count)
                return await ask(start, half) + await ask(start + half, count - half)

            for start in range(0, len(lines), LLM_BATCH):
                out.extend(await ask(start, min(LLM_BATCH, len(lines) - start)))
    except openai.APITimeoutError as e:
        raise TranslateError("ИИ не ответил вовремя") from e
    except openai.APIConnectionError as e:
        raise TranslateError("Нет связи с ИИ для перевода — запущен ли он?") from e
    except openai.APIError as e:
        raise TranslateError(f"ИИ ответил ошибкой ({type(e).__name__})") from e
    return out


async def translate(lines: list[str], target: str, providers: list[str] | None = None, *, artist: str = "", title: str = "",
                    source: str | None = None) -> tuple[list[str], str]:
    """The lines in `target`, translated by the Hub's LLM: (translations, 'llm'). Empty lines stay empty; a line
    that repeats is translated once."""
    unique = list(dict.fromkeys(x.strip() for x in lines if x.strip()))
    if not unique:
        return ["" for _ in lines], "llm"
    if providers is not None and "llm" not in providers:
        raise TranslateError("Перевод через ИИ выключен")
    got = await llm(unique, target, artist=artist, title=title)
    if _same_shape(got, len(unique)):
        done = dict(zip(unique, got, strict=True))
        raw = [done.get(x.strip(), "") for x in lines]
        return strip_untranslated(lines, raw, target), "llm"
    raise TranslateError("Переводчик вернул не столько строк, сколько в тексте")
