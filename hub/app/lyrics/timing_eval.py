"""Acoustic timing evaluation against Whisper word stamps and karaoke span hygiene."""

from __future__ import annotations

import difflib
import re
import statistics
from dataclasses import dataclass

from app.lyrics import vocal_math as vocal_match
from app.models.library import TrackAudioAnalysis

HEALTHY_WORD_MAX_IQR_MS = 950
HEALTHY_SYNCED_MAX_IQR_MS = 1150
HEALTHY_MAX_OFFSET_MS = 18_000
MAX_SINGLE_WORD_MS = 4500

_ALNUM_RE = re.compile(r"\w+", re.UNICODE)
_CJK_CHAR_RE = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]")


@dataclass(frozen=True)
class WhisperWord:
    start_ms: int
    end_ms: int
    norm: str


@dataclass(frozen=True)
class TimingMetrics:
    offset_ms: int
    drift_iqr_ms: int | None
    anchored_lines: int


def norm_word(token: str) -> str:
    return "".join(_ALNUM_RE.findall(token.casefold().replace("ё", "е")))


def extract_whisper_words(analysis: TrackAudioAnalysis | None) -> tuple[list[WhisperWord], list[str], float | None]:
    if analysis is None:
        return [], [], None
    vr = float(analysis.vocal_ratio) if analysis.vocal_ratio is not None else None
    if not isinstance(analysis.transcript_json, list):
        return [], [], vr
    words: list[WhisperWord] = []
    lines: list[str] = []
    for ln in analysis.transcript_json:
        if not isinstance(ln, dict):
            continue
        txt = str(ln.get("text") or "").strip()
        if not txt or vocal_match.is_hallucination_line(txt):
            continue
        lines.append(txt)
        raw_words = ln.get("words")
        if isinstance(raw_words, list) and raw_words:
            for w in raw_words:
                if not isinstance(w, dict):
                    continue
                nw = norm_word(str(w.get("text") or ""))
                t_val = w.get("t")
                e_val = w.get("end")
                if nw and isinstance(t_val, (int, float)):
                    st = int(t_val)
                    en = int(e_val) if isinstance(e_val, (int, float)) else st + 240
                    words.append(WhisperWord(start_ms=st, end_ms=max(st + 60, en), norm=nw))
        else:
            raw_tl = ln.get("t")
            t_line = int(raw_tl) if isinstance(raw_tl, (int, float)) else 0
            toks = [norm_word(t) for t in txt.split() if norm_word(t)]
            for idx, nw in enumerate(toks):
                st = t_line + idx * 280
                words.append(WhisperWord(start_ms=st, end_ms=st + 240, norm=nw))
    return words, lines, vr


def is_unsplit_cjk_word_timing(lines_json: list[dict[str, object]] | None) -> bool:
    """True when unspaced CJK lines were tokenized as 1 giant 'word' per line instead of real words/morphemes."""
    if not lines_json:
        return False
    cjk_lines = 0
    single_span_lines = 0
    for ln in lines_json:
        txt = str(ln.get("text") or "").strip()
        if len(_CJK_CHAR_RE.findall(txt)) < 4:
            continue
        raw_words = ln.get("words")
        if not isinstance(raw_words, list) or not raw_words:
            continue
        cjk_lines += 1
        if len(raw_words) <= 1:
            single_span_lines += 1
    return cjk_lines >= 4 and (single_span_lines / cjk_lines) >= 0.60


def clamp_runaway_word_ends(lines_json: list[dict[str, object]]) -> list[dict[str, object]]:
    """Clamp multi-ten-second word `end` stretches across instrumental breaks to at most `MAX_SINGLE_WORD_MS`."""
    changed = False
    out: list[dict[str, object]] = []
    for li, ln in enumerate(lines_json):
        raw_words = ln.get("words")
        if not isinstance(raw_words, list) or not raw_words:
            out.append(ln)
            continue
        raw_nxt_line = lines_json[li + 1].get("t") if li + 1 < len(lines_json) else None
        next_line_t = int(raw_nxt_line) if isinstance(raw_nxt_line, (int, float)) else None
        new_words: list[dict[str, object]] = []
        line_changed = False
        for wi, w in enumerate(raw_words):
            if not isinstance(w, dict):
                continue
            wt = w.get("t")
            we = w.get("end")
            if not isinstance(wt, (int, float)) or not isinstance(we, (int, float)):
                new_words.append(w)
                continue
            st = int(wt)
            cap = st + MAX_SINGLE_WORD_MS
            raw_nwt = raw_words[wi + 1].get("t") if (wi + 1 < len(raw_words) and isinstance(raw_words[wi + 1], dict)) else None
            if isinstance(raw_nwt, (int, float)):
                cap = min(cap, max(st + 80, int(raw_nwt)))
            elif next_line_t is not None and next_line_t > st:
                cap = min(cap, next_line_t)
            if int(we) > cap:
                new_words.append({**w, "end": cap})
                line_changed = True
            else:
                new_words.append(w)
        if line_changed:
            changed = True
            last_end = new_words[-1].get("end") if new_words else None
            cloned = {**ln, "words": new_words}
            raw_le = ln.get("end")
            if isinstance(last_end, int) and isinstance(raw_le, (int, float)) and int(raw_le) > last_end:
                cloned["end"] = last_end
            out.append(cloned)
        else:
            out.append(ln)
    return out if changed else lines_json


def join_syllable_words(raw_words: list[object]) -> list[tuple[int, str]]:
    """Merge consecutive `part: True` syllable spans (`"clas" + "sic"`) into full normalized words at first-syllable `t`."""
    joined: list[tuple[int, str]] = []
    buf_t: int | None = None
    buf_parts: list[str] = []
    for w in raw_words:
        if not isinstance(w, dict):
            continue
        txt = str(w.get("text") or "").strip()
        wt = w.get("t")
        if not txt or not isinstance(wt, (int, float)):
            if buf_t is not None and buf_parts:
                if nw := norm_word("".join(buf_parts)):
                    joined.append((buf_t, nw))
            buf_t = None
            buf_parts = []
            continue
        if buf_t is None:
            buf_t = int(wt)
        buf_parts.append(txt)
        continues_word = bool(w.get("part")) and not txt.endswith(("-", "–", "—"))
        if not continues_word:
            if nw := norm_word("".join(buf_parts)):
                joined.append((buf_t, nw))
            buf_t = None
            buf_parts = []
    if buf_t is not None and buf_parts:
        if nw := norm_word("".join(buf_parts)):
            joined.append((buf_t, nw))
    return joined


def evaluate_timing_against_whisper(
    lines_json: list[dict[str, object]] | None,
    whisper_words: list[WhisperWord],
) -> TimingMetrics:
    """Measure timing offset and internal drift IQR (ms) of `lines_json` against actual Whisper vocal word stamps."""
    if not lines_json or len(whisper_words) < 6:
        return TimingMetrics(offset_ms=0, drift_iqr_ms=None, anchored_lines=0)

    timed_tokens: list[tuple[int, int, bool, int, str]] = []
    for li, ln in enumerate(lines_json):
        raw_lt = ln.get("t")
        line_t = int(raw_lt) if isinstance(raw_lt, (int, float)) else 0
        raw_words = ln.get("words")
        if isinstance(raw_words, list) and raw_words:
            for wi_counter, (wt_ms, nw) in enumerate(join_syllable_words(raw_words)):
                timed_tokens.append((li, wi_counter, True, wt_ms, nw))
        else:
            # Line-only synced lyrics only carry the line-start timestamp `line_t`; never stretch words across
            # inter-line silence (`next_t - line_t`), which biases `offset_ms` negative and makes lyrics rush.
            toks = [norm_word(t) for t in str(ln.get("text") or "").split() if norm_word(t)]
            for wi, nw in enumerate(toks):
                timed_tokens.append((li, wi, False, line_t, nw))

    if len(timed_tokens) < 4:
        return TimingMetrics(offset_ms=0, drift_iqr_ms=None, anchored_lines=0)

    t_norms = [x[4] for x in timed_tokens]
    w_norms = [w.norm for w in whisper_words]
    if len(w_norms) < 8 or (len(w_norms) < 24 and len(w_norms) < round(0.40 * len(t_norms))):
        return TimingMetrics(offset_ms=0, drift_iqr_ms=None, anchored_lines=0)
    matcher = difflib.SequenceMatcher(a=t_norms, b=w_norms, autojunk=False)

    matched_tokens = 0
    word_timed_deltas: dict[int, list[int]] = {}
    line_start_hits: dict[int, tuple[int, int]] = {}
    for block in matcher.get_matching_blocks():
        matched_tokens += block.size
        for k in range(block.size):
            li, wi, is_word_stamped, t_ms, _ = timed_tokens[block.a + k]
            w_ms = whisper_words[block.b + k].start_ms
            if is_word_stamped:
                word_timed_deltas.setdefault(li, []).append(w_ms - t_ms)
            elif wi <= 1:
                est_line_vocal_start = w_ms - (240 if wi == 1 else 0)
                prev = line_start_hits.get(li)
                if prev is None or wi < prev[0]:
                    line_start_hits[li] = (wi, est_line_vocal_start - t_ms)

    per_line = [round(statistics.median(ds)) for ds in word_timed_deltas.values() if ds]
    for li, (_wi, delta_ms) in line_start_hits.items():
        if li not in word_timed_deltas:
            per_line.append(delta_ms)

    enough_anchors = (len(per_line) >= 8 and matched_tokens >= 20) or matched_tokens >= max(6, round(0.35 * len(t_norms)))
    if not enough_anchors or len(per_line) < 4:
        return TimingMetrics(offset_ms=0, drift_iqr_ms=None, anchored_lines=len(per_line))

    per_line_sorted = sorted(per_line)
    med = round(statistics.median(per_line_sorted))
    q25 = per_line_sorted[len(per_line_sorted) // 4]
    q75 = per_line_sorted[(3 * len(per_line_sorted)) // 4]
    iqr = int(q75 - q25)
    applied_offset = med if (200 <= abs(med) <= HEALTHY_MAX_OFFSET_MS and iqr <= HEALTHY_SYNCED_MAX_IQR_MS) else 0
    return TimingMetrics(offset_ms=applied_offset, drift_iqr_ms=iqr, anchored_lines=len(per_line))


def pick_preview_ms(lines_json: list[dict[str, object]] | None) -> int:
    """Choose a good singing timestamp (14s..75s into the track, 1.2s before line start) for 1-click ear audition."""
    if not lines_json:
        return 15_000
    candidates: list[int] = []
    for ln in lines_json:
        t_val = ln.get("t")
        txt = str(ln.get("text") or "").strip()
        if not isinstance(t_val, (int, float)) or len(txt.split()) < 3:
            continue
        t_ms = int(t_val)
        if 14_000 <= t_ms <= 75_000:
            return max(0, t_ms - 1200)
        if t_ms > 2000:
            candidates.append(t_ms)
    if candidates:
        pick = candidates[min(2, len(candidates) - 1)]
        return max(0, pick - 1200)
    return 0
