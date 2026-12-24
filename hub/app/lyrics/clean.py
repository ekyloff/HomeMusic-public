"""Deterministic stripping of ad lines, watermarks, URLs, and edge credit blocks from lyrics."""

from __future__ import annotations

import re
from collections import Counter
from dataclasses import dataclass

_WORD_RE = re.compile(r"[\w']+", re.UNICODE)

STRONG_JUNK_RE = re.compile(
    r"https?://|www\.|\bt\.me/|\b(?:vk\.com|vk\.cc|youtu\.be|youtube\.com|instagram\.com|tiktok\.com|boosty\.to|patreon\.com|genius\.com)\b"
    r"|\b[\w-]{2,}\.(?:com|ru|net|org|me|io|su|рф|fm|to|cc)(?:/\S*)?(?=\s|$)"
    r"|^\s*\d+\s*contributors?\b|\bembed\s*$|^\s*you might also like\s*$|\bget tickets\b|^\s*see .{2,40} live\s*$"
    r"|lyrics (?:provided|powered|licensed) by|^\s*(?:paroles|текст песни|перевод песни)\b.{0,80}$"
    r"|\b(?:musixmatch|lyricfind|megalyrics|amalgama-lab)\b|^\s*translations?\s*$"
    r"|^\s*(?:synced|synchronized|synchronised|lrc|timed|subtitles?|тайминг|синхронизаци\w*|текст\s+добавил\w*|источник)\s*(?:by|от|[:：—–-])\s*\S.{0,80}$",
    re.I,
)

_ROLE = (
    r"lyrics?|words|music|vocals?|vo|composed|composer|composition|arranged|arrangement|arranger|arr|written|writer"
    r"|writers|songwriters?|produced|producers?|production|prod\.?|beat|mix(?:ed)?|mixing|mastered|mastering|recorded|recording"
    r"|engineer(?:ed)?|guitars?|bass|drums|piano|keyboards?|synth(?:esizer)?s?|strings|programming"
    r"|illust(?:ration)?|art(?:work)?|movie|video|mv|animation|original|tuning|lyricist|translat(?:ion|ed)"
    r"|作詞|作曲|編曲|作词|编曲|制作人|混音|母带|歌|唄|ボーカル|イラスト|動画|調声"
    r"|слова|музыка|автор(?:\s+текста)?|вокал|аранжировка|сведение|мастеринг|продюсер|бит"
)
CREDIT_LINE_RE = re.compile(
    rf"^\s*(?:{_ROLE})(?:\s*(?:,|&|/|and|и)\s*(?:{_ROLE}))*(?:\s+by)?\s*[:：]\s*\S.{{0,70}}$",
    re.I,
)

SECTION_HEADER_RE = re.compile(
    r"^\s*[\[\(（【]\s*(?:verse|chorus|hook|bridge|intro|outro|pre-?chorus|post-?chorus|refrain|interlude|skit|solo|instrumental|part"
    r"|куплет|припев|интро|аутро|бридж|проигрыш|вступление|концовка)"
    r"(?:\s*[\d#№ivx]+)?(?:\s*[:：\-–—]\s*[^\]\)）】]{1,50})?\s*[\]\)）】]\s*$",
    re.I,
)

_TITLE_BANNER_SEP_RE = re.compile(r"\s+[-–—]\s+")

EDGE_PROMO_RE = re.compile(
    r"(?:@\w{3,}"
    r"|\bподпиш(?:ись|итесь)\b|\bподписывай(?:ся|тесь)\b"
    r"|\bнаш\s+(?:телеграм|telegram|тг|канал|паблик|чат)\b"
    r"|\bбольше\s+(?:текстов|треков|музыки)\s+(?:в|на)\b"
    r"|\bsubscribe\s+to\b|\blike\s+and\s+subscribe\b|\bfollow\s+@"
    r"|^\s*\[?\s*реклама\b.*\]?\s*$"
    r"|\bпромокод\b|\bpromo\s*code\b|\bспонсор\s+(?:выпуска|трека|канала)\b)",
    re.I,
)


@dataclass(frozen=True)
class CleanedLyrics:
    lines_json: list[dict[str, object]] | None
    plain: str | None
    lines_text: list[str]
    stripped_ads: list[str]


def _norm(text: str) -> str:
    return " ".join(_WORD_RE.findall(text.casefold().replace("ё", "е")))


def _is_credit_line(text: str) -> bool:
    if not CREDIT_LINE_RE.match(text):
        return False
    parts = re.split(r"[:：]", text, maxsplit=1)
    if len(parts) < 2:
        return False
    val = parts[1].strip()
    return len(val.split()) <= 7 and not val.endswith(("?", "!"))


def is_section_header(text: str) -> bool:
    return bool(SECTION_HEADER_RE.match(text.strip()))


def find_junk_indices(lines: list[str]) -> list[int]:
    """Return sorted 0-based indices of strong junk, edge credits, and non-repeated edge promo lines."""
    n = len(lines)
    if n == 0:
        return []

    drop: set[int] = set()
    non_empty = [i for i, raw in enumerate(lines) if raw.strip()]
    if not non_empty:
        return []

    for i in non_empty:
        if STRONG_JUNK_RE.search(lines[i].strip()):
            drop.add(i)

    # Leading credit block (including Kugou/NetEase `Title - Artist` line 0 immediately above `Lyrics by: ...`)
    head_indices = non_empty[:6]
    head_credits = {i for i in head_indices if _is_credit_line(lines[i].strip())}
    if head_credits:
        drop.update(head_credits)
        first_idx = head_indices[0]
        first_txt = lines[first_idx].strip()
        if (
            first_idx not in drop
            and len(head_indices) >= 2
            and head_indices[1] in head_credits
            and len(first_txt) <= 80
            and _TITLE_BANNER_SEP_RE.search(first_txt)
        ):
            first_norm = _norm(first_txt)
            repeats = sum(1 for j in non_empty[1:] if _norm(lines[j]) == first_norm)
            if repeats == 0:
                drop.add(first_idx)

    # Trailing credit block
    for i in reversed(non_empty[-4:]):
        if i in drop:
            continue
        if _is_credit_line(lines[i].strip()):
            drop.add(i)
        else:
            break

    remaining = [i for i in non_empty if i not in drop]
    if len(remaining) >= 4:
        norm_counts = Counter(_norm(lines[i]) for i in remaining if _norm(lines[i]))
        edge_candidates = set(remaining[:2] + remaining[-2:])
        for i in edge_candidates:
            txt = lines[i].strip()
            norm = _norm(txt)
            if EDGE_PROMO_RE.search(txt) and norm_counts.get(norm, 0) <= 1:
                drop.add(i)

    # Never wipe out the entire text if a 1-2 line stub matched everything
    if len(drop) >= len(non_empty):
        return []
    return sorted(drop)


def clean_lyrics_payload(
    lines_json: list[dict[str, object]] | None,
    plain: str | None,
) -> CleanedLyrics:
    """Strip ad watermarks, URLs, and edge credits/promos from either timed `lines_json` or `plain` text."""
    if lines_json:
        raw_texts = [str(item.get("text") or "") for item in lines_json]
        drop_set = set(find_junk_indices(raw_texts))
        kept_json: list[dict[str, object]] = []
        kept_texts: list[str] = []
        stripped: list[str] = []
        for idx, item in enumerate(lines_json):
            txt = str(item.get("text") or "").strip()
            if idx in drop_set:
                if txt:
                    stripped.append(txt)
                continue
            if txt and is_section_header(txt):
                continue
            kept_json.append(item)
            if txt:
                kept_texts.append(txt)
        out_plain = "\n".join(kept_texts) if kept_texts else None
        return CleanedLyrics(
            lines_json=kept_json if kept_json else None,
            plain=out_plain,
            lines_text=kept_texts,
            stripped_ads=stripped,
        )

    raw_lines = (plain or "").replace("\r\n", "\n").replace("\r", "\n").split("\n")
    drop_set = set(find_junk_indices(raw_lines))
    kept_raw: list[str] = []
    stripped_plain: list[str] = []
    for idx, line in enumerate(raw_lines):
        if idx in drop_set:
            if line.strip():
                stripped_plain.append(line.strip())
            continue
        if line.strip() and is_section_header(line):
            continue
        kept_raw.append(line)

    cleaned_str = "\n".join(kept_raw).strip()
    non_empty_texts = [ln.strip() for ln in cleaned_str.splitlines() if ln.strip()]
    return CleanedLyrics(
        lines_json=None,
        plain=cleaned_str or None,
        lines_text=non_empty_texts,
        stripped_ads=stripped_plain,
    )
