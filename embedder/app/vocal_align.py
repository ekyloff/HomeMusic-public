"""Pure-CPU lyrics alignment, cut/trimmed version detection, and vocal censorship detection for `embedder.vocal`."""

from __future__ import annotations

import difflib
import re
from dataclasses import dataclass

import numpy as np

WHISPER_SR = 16000
_WORD_RE = re.compile(r"[\w']+", re.UNICODE)
_CJK_RE = re.compile(r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]")


@dataclass(frozen=True)
class WordStamp:
    w: str
    start_ms: int
    end_ms: int


@dataclass(frozen=True)
class CensorHit:
    at_ms: int
    end_ms: int
    word: str
    kind: str  # "mute" | "bleep"
    confidence: float


@dataclass(frozen=True)
class TrimSpan:
    start_idx: int
    end_idx: int
    total_lines: int
    kept_lines: int
    trimmed_start_lines: int
    trimmed_end_lines: int

    @property
    def trimmed(self) -> bool:
        return self.trimmed_start_lines > 0 or self.trimmed_end_lines > 0


@dataclass(frozen=True)
class AlignmentOut:
    match_ratio: float | None
    suggested_offset_ms: int | None
    aligned_lines: list[dict[str, object]]
    censor_hits: list[CensorHit]
    offset_iqr_ms: int | None = None
    forced_aligned: bool = False
    trimmed: bool = False
    total_lines: int = 0
    kept_lines: int = 0
    trimmed_start_lines: int = 0
    trimmed_end_lines: int = 0


def _norm_word(word: str) -> str:
    return word.casefold().replace("ё", "е").strip("'")


def _tokenize_line(line: str) -> list[str]:
    return [m.group(0) for m in _WORD_RE.finditer(line)]


def _display_tokens(line: str) -> list[tuple[str, str]]:
    """Return `(display_slice, raw_word)` per word so concatenating `display_slice` reproduces `line` verbatim."""
    matches = list(_WORD_RE.finditer(line))
    return [
        (line[0 if i == 0 else m.start() : len(line) if i == len(matches) - 1 else matches[i + 1].start()], m.group(0))
        for i, m in enumerate(matches)
    ]


def _detect_bleep(segment: np.ndarray, sr: int) -> bool:
    """True when a short vocal window is dominated by a narrowband ~700..1600 Hz censor bleep tone."""
    if len(segment) < 256:
        return False
    rms = float(np.sqrt(np.mean(segment.astype(np.float64) ** 2)))
    if rms < 0.015:
        return False
    win = segment * np.hanning(len(segment))
    power = np.abs(np.fft.rfft(win)) ** 2
    total = float(power.sum())
    if total <= 1e-9:
        return False
    freqs = np.fft.rfftfreq(len(win), d=1.0 / sr)
    peak_idx = int(np.argmax(power))
    peak_freq = float(freqs[peak_idx])
    if not (700.0 <= peak_freq <= 1650.0):
        return False
    band = (freqs >= peak_freq - 60.0) & (freqs <= peak_freq + 60.0)
    return float(power[band].sum()) / total >= 0.65


def detect_censor_hits(
    vocal_mono: np.ndarray,
    sr: int,
    aligned_lines: list[dict[str, object]],
    watch_words: set[str],
) -> list[CensorHit]:
    """Inspect vocal stem energy and spectrum at expected timestamps of watched (profane) words."""
    if len(vocal_mono) < sr or not aligned_lines or not watch_words:
        return []
    hits: list[CensorHit] = []
    n_samples = len(vocal_mono)
    for line in aligned_lines:
        words = line.get("words")
        if not isinstance(words, list):
            continue
        for entry in words:
            if not isinstance(entry, dict):
                continue
            raw_text = str(entry.get("text") or entry.get("w") or "")
            m_word = _WORD_RE.search(raw_text)
            w = m_word.group(0) if m_word else raw_text.strip()
            if _norm_word(w) not in watch_words:
                continue
            start_ms = int(entry.get("t") or 0)
            end_ms = int(entry.get("end") or start_ms + 300)
            if end_ms <= start_ms:
                end_ms = start_ms + 250
            s0 = max(0, int(start_ms * sr / 1000))
            s1 = min(n_samples, int(end_ms * sr / 1000))
            if s1 - s0 < int(0.08 * sr):
                continue
            seg = vocal_mono[s0:s1]
            # Context window: 2.0s before and after, excluding the word itself.
            c0 = max(0, s0 - 2 * sr)
            c1 = min(n_samples, s1 + 2 * sr)
            ctx_parts = [p for p in (vocal_mono[c0:s0], vocal_mono[s1:c1]) if len(p) > 0]
            if not ctx_parts:
                continue
            ctx = np.concatenate(ctx_parts)
            ctx_rms = float(np.sqrt(np.mean(ctx.astype(np.float64) ** 2)))
            seg_rms = float(np.sqrt(np.mean(seg.astype(np.float64) ** 2)))
            if _detect_bleep(seg, sr):
                hits.append(CensorHit(at_ms=start_ms, end_ms=end_ms, word=w, kind="bleep", confidence=0.9))
            elif ctx_rms >= 0.015 and seg_rms < ctx_rms * 0.18:
                conf = round(max(0.5, min(0.98, 1.0 - seg_rms / max(ctx_rms * 0.25, 1e-6))), 2)
                hits.append(CensorHit(at_ms=start_ms, end_ms=end_ms, word=w, kind="mute", confidence=conf))
    return hits


def _ngrams(text: str, n: int) -> set[str]:
    if len(text) < n:
        return {text} if text else set()
    return {text[i : i + n] for i in range(len(text) - n + 1)}


def whisper_match_ratio(lyrics_lines: list[str], whisper_words: list[WordStamp]) -> float:
    """Short-side n-gram containment between known `lyrics_lines` and Whisper words (CJK-aware & typo-tolerant)."""
    if not lyrics_lines or not whisper_words:
        return 0.0
    l_raw = " ".join(lyrics_lines).casefold().replace("ё", "е")
    w_raw = " ".join(w.w for w in whisper_words).casefold().replace("ё", "е")
    l_letters = [c for c in l_raw if c.isalpha()]
    w_letters = [c for c in w_raw if c.isalpha()]
    l_cjk = (len(_CJK_RE.findall(l_raw)) / len(l_letters)) if l_letters else 0.0
    w_cjk = (len(_CJK_RE.findall(w_raw)) / len(w_letters)) if w_letters else 0.0
    if l_cjk >= 0.25 and w_cjk >= 0.25:
        g_l = _ngrams("".join(re.findall(r"\w+", l_raw)), 2)
        g_w = _ngrams("".join(re.findall(r"\w+", w_raw)), 2)
    else:
        g_l = _ngrams(" ".join(_WORD_RE.findall(l_raw)), 4)
        g_w = _ngrams(" ".join(_WORD_RE.findall(w_raw)), 4)
    denom = min(len(g_l), len(g_w))
    if denom == 0:
        return 0.0
    return round(len(g_l & g_w) / denom, 4)


def _active_vocal_ms(vocal_mono: np.ndarray, sr: int, start_ms: int, end_ms: int) -> int:
    """Estimate active vocal duration (ms) in `[start_ms, end_ms]` on an isolated vocal stem using adaptive RMS."""
    if len(vocal_mono) == 0 or end_ms <= start_ms:
        return 0
    step = max(1, sr // 10)  # 100 ms frames
    n_frames = len(vocal_mono) // step
    if n_frames == 0:
        return 0
    frames = vocal_mono[: n_frames * step].reshape(n_frames, step)
    rms = np.sqrt(np.mean(frames.astype(np.float64) ** 2, axis=1))
    loud = rms[rms >= 0.008]
    ref_rms = max(0.010, float(np.percentile(loud, 75)) * 0.12) if len(loud) >= 5 else 0.015
    f0 = max(0, min(n_frames, start_ms // 100))
    f1 = max(f0, min(n_frames, (end_ms + 99) // 100))
    return int(np.sum(rms[f0:f1] >= ref_rms)) * 100


def _has_repeated_chorus_jump(
    unmatched_lines: list[int],
    anchored_lines: list[int],
    line_norms: list[list[str]],
    anchored: list[tuple[int, int, int, int]],
) -> bool:
    """True when `unmatched_lines` repeat lines already anchored (e.g. a chorus) AND `SequenceMatcher` jumped
    across a large unanchored time gap (> 18 s) to align an earlier chorus with a later chorus's timestamps."""
    if not unmatched_lines or not anchored_lines or len(anchored) < 2:
        return False
    # Check whether there is a suspiciously large time jump between consecutive anchored lines relative to words.
    big_jump = False
    for idx in range(len(anchored) - 1):
        li_a, _, end_a, _ = anchored[idx]
        li_b, start_b, _, _ = anchored[idx + 1]
        gap_ms = start_b - end_a
        between_words = sum(len(line_norms[k]) for k in range(li_a + 1, li_b) if line_norms[k])
        if gap_ms >= 18_000 and gap_ms > max(18_000, between_words * 900):
            big_jump = True
            break
    if not big_jump:
        return False
    anchored_set = {tuple(line_norms[li]) for li in anchored_lines if len(line_norms[li]) >= 3}
    if not anchored_set:
        return False
    repeated = sum(1 for li in unmatched_lines if tuple(line_norms[li]) in anchored_set)
    return repeated >= 2 and repeated / len(unmatched_lines) >= 0.25


def detect_trimmed_slice(
    lyrics_lines: list[str],
    whisper_words: list[WordStamp],
    *,
    vocal_mono: np.ndarray | None = None,
    sr: int = WHISPER_SR,
    audio_duration_ms: int | None = None,
    expected_duration_ms: int | None = None,
) -> TrimSpan:
    """Detect when audio is a cut/shortened version singing only a contiguous slice of `lyrics_lines`.

    Trims leading and/or trailing lines only when:
    1. When `expected_duration_ms` (catalog duration) is given, the file is actually shorter (`> 8 s` shorter).
    2. The song matches (`whisper_match_ratio >= 0.35`) with reliable multi-word anchors.
    3. There is physically insufficient active vocal time on the isolated vocal stem (or total audio time) before
       the first anchored line / after the last anchored line to have sung the missing lines, AND the unmatched
       leading/trailing lines do not simply repeat a chorus aligned elsewhere by `SequenceMatcher`.
    4. At least 3 lines or 15% of the lyrics are missing (avoids trimming tiny intro/outro ad-libs).
    """
    line_norms: list[list[str]] = [[_norm_word(tok) for _, tok in _display_tokens(ln)] for ln in lyrics_lines]
    non_empty = [li for li, toks in enumerate(line_norms) if toks]
    full = TrimSpan(0, len(lyrics_lines), len(non_empty), len(non_empty), 0, 0)
    if len(non_empty) < 6 or not whisper_words or whisper_match_ratio(lyrics_lines, whisper_words) < 0.35:
        return full

    if audio_duration_ms is not None:
        audio_end_ms = audio_duration_ms
    elif vocal_mono is not None and len(vocal_mono) > 0:
        audio_end_ms = round(len(vocal_mono) * 1000 / sr)
    else:
        audio_end_ms = max(w.end_ms for w in whisper_words)

    if expected_duration_ms is not None and expected_duration_ms > 0 and audio_end_ms >= expected_duration_ms - 8000:
        return full

    flat_lines: list[int] = []
    l_norms: list[str] = []
    for li, toks in enumerate(line_norms):
        for norm in toks:
            flat_lines.append(li)
            l_norms.append(norm)
    w_norms = [_norm_word(w.w) for w in whisper_words]
    matcher = difflib.SequenceMatcher(a=l_norms, b=w_norms, autojunk=False)
    hits_by_line: dict[int, list[tuple[str, WordStamp]]] = {}
    for block in matcher.get_matching_blocks():
        for k in range(block.size):
            a_idx = block.a + k
            li = flat_lines[a_idx]
            hits_by_line.setdefault(li, []).append((l_norms[a_idx], whisper_words[block.b + k]))

    anchored: list[tuple[int, int, int, int]] = []  # (line_idx, first_ms, last_ms, hit_count)
    for li in non_empty:
        toks = line_norms[li]
        hits = hits_by_line.get(li) or []
        if not hits:
            continue
        strong = (
            len(hits) >= 2 and (len(hits) / len(toks) >= 0.35 or sum(len(w) for w, _ in hits) >= 7)
        ) or (len(toks) == 1 and len(hits) == 1 and len(toks[0]) >= 4)
        if strong:
            anchored.append((li, min(ws.start_ms for _, ws in hits), max(ws.end_ms for _, ws in hits), len(hits)))

    if len(anchored) < 3 and not (len(anchored) >= 2 and sum(a[3] for a in anchored) >= 8):
        return full

    first_li, first_ms, _, _ = anchored[0]
    last_li, _, last_ms, _ = anchored[-1]
    span_words = sum(len(line_norms[li]) for li in non_empty if first_li <= li <= last_li)
    raw_pace = (last_ms - first_ms) / max(1, span_words) if last_ms > first_ms else 380.0
    pace_ms = max(260.0, min(550.0, raw_pace))

    anchored_line_ids = [li for li, _, _, _ in anchored]
    lead_lines = [li for li in non_empty if li < first_li]
    lead_words = sum(len(line_norms[li]) for li in lead_lines)
    trim_start = False
    if len(lead_lines) >= 2 and lead_words >= 8:
        expected_ms = max(len(lead_lines) * 1800.0, lead_words * pace_ms)
        early_w = sum(1 for w in whisper_words if w.end_ms <= first_ms - 500)
        avail_total_ms = max(0, first_ms)
        avail_vocal_ms = _active_vocal_ms(vocal_mono, sr, 0, first_ms) if vocal_mono is not None else avail_total_ms
        if (
            early_w <= max(3, int(lead_words * 0.15))
            and (avail_vocal_ms < expected_ms * 0.50 or avail_total_ms < expected_ms * 0.60)
            and not _has_repeated_chorus_jump(lead_lines, anchored_line_ids, line_norms, anchored)
        ):
            trim_start = True

    trail_lines = [li for li in non_empty if li > last_li]
    trail_words = sum(len(line_norms[li]) for li in trail_lines)
    trim_end = False
    if len(trail_lines) >= 2 and trail_words >= 8:
        expected_ms = max(len(trail_lines) * 1800.0, trail_words * pace_ms)
        late_w = sum(1 for w in whisper_words if w.start_ms >= last_ms + 500)
        avail_total_ms = max(0, audio_end_ms - last_ms)
        avail_vocal_ms = (
            _active_vocal_ms(vocal_mono, sr, last_ms, audio_end_ms) if vocal_mono is not None else avail_total_ms
        )
        # Chorus-jump guard: global SequenceMatcher often maps an earlier chorus to the final chorus timestamps,
        # leaving the repeated tail unmatched at the end of a full-length song.
        if (
            late_w <= max(4, int(trail_words * 0.18))
            and (avail_vocal_ms < expected_ms * 0.50 or avail_total_ms < expected_ms * 0.60)
            and not _has_repeated_chorus_jump(trail_lines, anchored_line_ids, line_norms, anchored)
        ):
            trim_end = True

    dropped_start = len(lead_lines) if trim_start else 0
    dropped_end = len(trail_lines) if trim_end else 0
    total_dropped = dropped_start + dropped_end
    kept = len(non_empty) - total_dropped
    if total_dropped == 0 or kept < 2 or (total_dropped < 3 and total_dropped / len(non_empty) < 0.15):
        return full

    return TrimSpan(
        start_idx=first_li if trim_start else 0,
        end_idx=(last_li + 1) if trim_end else len(lyrics_lines),
        total_lines=len(non_empty),
        kept_lines=kept,
        trimmed_start_lines=dropped_start,
        trimmed_end_lines=dropped_end,
    )


def estimate_mms_window_ms(
    lyrics_lines: list[str],
    whisper_words: list[WordStamp],
    *,
    existing_line_starts_ms: list[int] | None = None,
    total_ms: int,
) -> tuple[int, int]:
    """Bound the `[start_ms, end_ms]` audio slice fed to `MMS_FA` so unscripted spoken intro/outro skits,
    producer tags, or live crowd chatter outside the written lyrics cannot hijack CTC forced alignment."""
    if total_ms < 12_000 or not lyrics_lines:
        return 0, total_ms

    line_norms: list[list[str]] = [[_norm_word(tok) for _, tok in _display_tokens(ln)] for ln in lyrics_lines]
    flat_lines: list[int] = []
    l_norms: list[str] = []
    for li, toks in enumerate(line_norms):
        for norm in toks:
            flat_lines.append(li)
            l_norms.append(norm)
    if not l_norms:
        return 0, total_ms

    hits_by_line: dict[int, list[WordStamp]] = {}
    if whisper_words:
        w_norms = [_norm_word(w.w) for w in whisper_words]
        matcher = difflib.SequenceMatcher(a=l_norms, b=w_norms, autojunk=False)
        for block in matcher.get_matching_blocks():
            for k in range(block.size):
                li = flat_lines[block.a + k]
                hits_by_line.setdefault(li, []).append(whisper_words[block.b + k])

    strong_lines: list[tuple[int, int, int]] = []
    for li, toks in enumerate(line_norms):
        hits = hits_by_line.get(li) or []
        if len(hits) >= 2 or (len(toks) == 1 and len(hits) == 1 and len(toks[0]) >= 4):
            strong_lines.append((li, min(h.start_ms for h in hits), max(h.end_ms for h in hits)))

    has_peer = (
        existing_line_starts_ms is not None
        and len(existing_line_starts_ms) == len(lyrics_lines)
        and existing_line_starts_ms[0] >= 0
    )
    peer_0_ms = int(existing_line_starts_ms[0]) if has_peer and existing_line_starts_ms is not None else None

    est_whisper_0_ms: int | None = None
    first_strong_li = 0
    if strong_lines and strong_lines[0][0] <= 4:
        first_strong_li, first_hit_ms, _ = strong_lines[0]
        lead_toks = sum(len(line_norms[k]) for k in range(first_strong_li))
        est_whisper_0_ms = max(0, first_hit_ms - lead_toks * 450)

    crop_start_ms = 0
    cand_0: int | None = None
    if peer_0_ms is not None and peer_0_ms >= 4000:
        if est_whisper_0_ms is not None:
            cand_0 = min(peer_0_ms, est_whisper_0_ms)
        else:
            early_w = [w for w in whisper_words if w.end_ms <= peer_0_ms - 2000]
            if not early_w or whisper_match_ratio(lyrics_lines[:4], early_w) < 0.20:
                cand_0 = peer_0_ms
    elif est_whisper_0_ms is not None and est_whisper_0_ms >= 5000:
        early_w = [w for w in whisper_words if w.end_ms <= est_whisper_0_ms - 1500]
        head_slice = lyrics_lines[: max(4, first_strong_li + 3)]
        if not early_w or whisper_match_ratio(head_slice, early_w) < 0.20:
            cand_0 = est_whisper_0_ms

    if cand_0 is not None and cand_0 >= 4000:
        crop_start_ms = max(0, cand_0 - 1500)

    crop_end_ms = total_ms
    est_whisper_end_ms: int | None = None
    if strong_lines and strong_lines[-1][0] >= max(0, len(lyrics_lines) - 5):
        last_li, _, last_hit_ms = strong_lines[-1]
        trail_toks = sum(len(line_norms[k]) for k in range(last_li + 1, len(lyrics_lines)))
        est_whisper_end_ms = last_hit_ms + trail_toks * 500
    peer_end_ms = (
        int(existing_line_starts_ms[-1]) + max(4, len(line_norms[-1])) * 550 + 2000
        if has_peer and existing_line_starts_ms is not None
        else None
    )
    cand_end = max(peer_end_ms or 0, est_whisper_end_ms or 0)
    if cand_end > crop_start_ms + 5000 and total_ms - cand_end >= 8000:
        late_w = [w for w in whisper_words if w.start_ms >= cand_end + 1500]
        if not late_w or whisper_match_ratio(lyrics_lines[-4:], late_w) < 0.20:
            crop_end_ms = min(total_ms, cand_end + 2500)

    return crop_start_ms, crop_end_ms


def align_lyrics(
    lyrics_lines: list[str],
    whisper_words: list[WordStamp],
    *,
    existing_line_starts_ms: list[int] | None = None,
    vocal_mono: np.ndarray | None = None,
    sr: int = WHISPER_SR,
    watch_words: set[str] | None = None,
    forced_spans: list[tuple[int, int]] | None = None,
    trim: TrimSpan | None = None,
    expected_duration_ms: int | None = None,
) -> AlignmentOut:
    """Align known `lyrics_lines` onto `whisper_words` (upgrading timestamps with phoneme-level `forced_spans` from
    `MMS_FA` when available), returning match ratio, median timing offset, word-level lines, and censor-cut hits."""
    if not lyrics_lines or not whisper_words:
        return AlignmentOut(match_ratio=0.0 if lyrics_lines else None, suggested_offset_ms=None,
                            aligned_lines=[], censor_hits=[])

    if trim is None and forced_spans is None:
        trim = detect_trimmed_slice(
            lyrics_lines, whisper_words, vocal_mono=vocal_mono, sr=sr, expected_duration_ms=expected_duration_ms,
        )
        if trim.trimmed:
            lyrics_lines = lyrics_lines[trim.start_idx : trim.end_idx]
            if existing_line_starts_ms is not None:
                existing_line_starts_ms = existing_line_starts_ms[trim.start_idx : trim.end_idx]

    # Flatten lyric tokens with (line_index, word_index_in_line, display_slice, norm_word).
    lyric_tokens: list[tuple[int, int, str, str]] = []
    for li, raw_line in enumerate(lyrics_lines):
        for wi, (disp, tok) in enumerate(_display_tokens(raw_line)):
            lyric_tokens.append((li, wi, disp, _norm_word(tok)))

    if not lyric_tokens:
        return AlignmentOut(match_ratio=None, suggested_offset_ms=None, aligned_lines=[], censor_hits=[])

    w_norms = [_norm_word(w.w) for w in whisper_words]
    l_norms = [t[3] for t in lyric_tokens]

    matcher = difflib.SequenceMatcher(a=l_norms, b=w_norms, autojunk=False)
    matched: dict[int, WordStamp] = {}
    for block in matcher.get_matching_blocks():
        for k in range(block.size):
            matched[block.a + k] = whisper_words[block.b + k]

    match_ratio = max(round(len(matched) / len(lyric_tokens), 4), whisper_match_ratio(lyrics_lines, whisper_words))

    use_forced = forced_spans is not None and len(forced_spans) == len(lyric_tokens) and match_ratio >= 0.35
    anchors = sorted(matched)
    whisper_stamped: list[tuple[int, int]] = []
    if anchors:
        for idx in range(len(lyric_tokens)):
            if idx in matched:
                whisper_stamped.append((matched[idx].start_ms, matched[idx].end_ms))
                continue
            prev_a = max((a for a in anchors if a < idx), default=None)
            next_a = min((a for a in anchors if a > idx), default=None)
            if prev_a is not None and next_a is not None:
                frac = (idx - prev_a) / (next_a - prev_a)
                t0 = matched[prev_a].end_ms
                t1 = max(t0 + 100, matched[next_a].start_ms)
                start = round(t0 + frac * (t1 - t0))
                step = max(120, round((t1 - t0) / max(1, next_a - prev_a)))
                whisper_stamped.append((start, start + step))
            elif next_a is not None:
                gap = (next_a - idx) * 280
                start = max(0, matched[next_a].start_ms - gap)
                whisper_stamped.append((start, start + 260))
            elif prev_a is not None:
                gap = (idx - prev_a) * 280
                start = matched[prev_a].end_ms + gap - 280
                whisper_stamped.append((start, start + 260))
            else:
                whisper_stamped.append((0, 260))

    if (
        use_forced
        and forced_spans is not None
        and whisper_stamped
        and existing_line_starts_ms is not None
        and len(existing_line_starts_ms) == len(lyrics_lines)
        and len(lyrics_lines) >= 6
    ):
        mms_first: dict[int, int] = {}
        wh_first: dict[int, int] = {}
        for idx, (li, _wi, _tok, _norm) in enumerate(lyric_tokens):
            mms_first.setdefault(li, forced_spans[idx][0])
            wh_first.setdefault(li, whisper_stamped[idx][0])
        mms_diffs = [mms_first[li] - existing_line_starts_ms[li] for li in mms_first]
        wh_diffs = [wh_first[li] - existing_line_starts_ms[li] for li in wh_first]
        if len(mms_diffs) >= 6 and len(wh_diffs) >= 6:
            mms_med = float(np.median(np.array(mms_diffs, dtype=np.float64)))
            wh_med = float(np.median(np.array(wh_diffs, dtype=np.float64)))
            mms_res = sorted(abs(d - mms_med) for d in mms_diffs)
            wh_res = sorted(abs(d - wh_med) for d in wh_diffs)
            if mms_res[-3] > 3200 and wh_res[-3] < mms_res[-3] * 0.5:
                use_forced = False

    stamped: list[tuple[int, int]] = forced_spans if (use_forced and forced_spans is not None) else whisper_stamped

    aligned_lines: list[dict[str, object]] = []
    offsets: list[int] = []
    if stamped:
        by_line: dict[int, list[dict[str, object]]] = {}
        line_first_ms: dict[int, int] = {}
        line_anchored: set[int] = set()
        for idx, (li, _wi, tok, _norm) in enumerate(lyric_tokens):
            start_ms, end_ms = stamped[idx]
            by_line.setdefault(li, []).append({"t": start_ms, "end": max(start_ms + 80, end_ms), "text": tok})
            line_first_ms.setdefault(li, start_ms)
            if use_forced or idx in matched:
                line_anchored.add(li)
        for li, raw_line in enumerate(lyrics_lines):
            words_list = by_line.get(li)
            if not words_list:
                continue
            line_start = line_first_ms[li]
            aligned_lines.append({"t": line_start, "text": raw_line, "words": words_list})
            if existing_line_starts_ms and li < len(existing_line_starts_ms) and li in line_anchored:
                offsets.append(line_start - existing_line_starts_ms[li])

    suggested_offset_ms: int | None = None
    offset_iqr_ms: int | None = None
    if len(offsets) >= 4:
        arr = np.array(offsets, dtype=np.float64)
        med = round(float(np.median(arr)))
        q25, q75 = np.percentile(arr, [25, 75])
        offset_iqr_ms = round(float(q75 - q25))
        if abs(med) <= 60_000:
            suggested_offset_ms = med

    censor_hits = (
        detect_censor_hits(vocal_mono, sr, aligned_lines, {_norm_word(w) for w in watch_words})
        if vocal_mono is not None and watch_words and match_ratio >= 0.35
        else []
    )
    ok_align = bool(aligned_lines and match_ratio >= 0.35)
    is_trimmed = bool(ok_align and trim is not None and trim.trimmed)
    return AlignmentOut(
        match_ratio=match_ratio,
        suggested_offset_ms=suggested_offset_ms,
        aligned_lines=aligned_lines if ok_align else [],
        censor_hits=censor_hits,
        offset_iqr_ms=offset_iqr_ms,
        forced_aligned=bool(use_forced and ok_align),
        trimmed=is_trimmed,
        total_lines=trim.total_lines if (is_trimmed and trim is not None) else 0,
        kept_lines=trim.kept_lines if (is_trimmed and trim is not None) else 0,
        trimmed_start_lines=trim.trimmed_start_lines if (is_trimmed and trim is not None) else 0,
        trimmed_end_lines=trim.trimmed_end_lines if (is_trimmed and trim is not None) else 0,
    )
