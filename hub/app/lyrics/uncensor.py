"""Censor-mask detection, mask-tolerant lyric clustering, and cross-length uncensored word grafting."""

from __future__ import annotations

import copy
import difflib
import hashlib
import re
from collections.abc import Sequence

from rapidfuzz import fuzz

from app.lyrics.timing_eval import norm_word as _norm_word

_TOKEN_RE = re.compile(r"[\w\*✱'\-\[\]()]+", re.UNICODE)
_ALNUM_RE = re.compile(r"\w+", re.UNICODE)
_STAR_MASK_RE = re.compile(r"[\*✱]")
_BLEEP_TOKEN_RE = re.compile(
    r"^(?:\[(?:цензура|censored|бип|beep|bleep)\]|\((?:цензура|censored|бип|beep|bleep)\)|\*+(?:цензура|censored|бип|beep|bleep)\*+|пи+(?:-и+)+)$",
    re.I,
)
_EDGE_PUNCT = "\"'«»„“”.,!?:;…—–[]()（）<>"
_WRAP_BRACKETS = "\"«»„“”[]()（）<>"
_TRAIL_PUNCT = ".,!?:;…"


def is_masked_token(token: str) -> bool:
    core = token.strip(_EDGE_PUNCT)
    if not core:
        return False
    if _BLEEP_TOKEN_RE.match(core):
        return True
    if _STAR_MASK_RE.search(core):
        return bool(_ALNUM_RE.search(core)) or len(core) >= 2
    return False


def has_censor_masks(lines_text: Sequence[str]) -> bool:
    for line in lines_text:
        for raw_tok in line.split():
            if is_masked_token(raw_tok):
                return True
    return False


def _mask_matches_clean(masked_tok: str, clean_tok: str) -> bool:
    m_core = masked_tok.strip(_EDGE_PUNCT).casefold().replace("ё", "е")
    c_core = _norm_word(clean_tok)
    if not c_core or len(c_core) < 2:
        return False
    if _BLEEP_TOKEN_RE.match(m_core):
        return True
    first_star = next((i for i, ch in enumerate(m_core) if ch in "*✱"), -1)
    if first_star < 0:
        return False
    last_star = max(i for i, ch in enumerate(m_core) if ch in "*✱")
    prefix = "".join(ch for ch in m_core[:first_star] if ch.isalnum())
    suffix = "".join(ch for ch in m_core[last_star + 1 :] if ch.isalnum())
    if not prefix and not suffix:
        return len(c_core) >= 2
    if prefix and not c_core.startswith(prefix):
        return False
    if suffix and not c_core.endswith(suffix):
        return False
    if len(c_core) < len(prefix) + len(suffix) + 1:
        return False
    if suffix:
        return abs(len(m_core) - len(c_core)) <= 3
    return True


def _adopt_clean_word(masked_tok: str, clean_tok: str) -> str:
    """Strip outer `[nigga]` brackets from `clean_tok` while preserving `masked_tok`'s trailing punctuation."""
    core = clean_tok.strip(_WRAP_BRACKETS).rstrip(_TRAIL_PUNCT)
    if not core:
        return clean_tok
    trail = ""
    i = len(masked_tok) - 1
    while i >= 0 and masked_tok[i] in _TRAIL_PUNCT:
        trail = masked_tok[i] + trail
        i -= 1
    return f"{core}{trail}"


def _unmask_tokens_against(tokens_a: list[str], tokens_b: list[str]) -> tuple[list[str], list[str]]:
    out_a = list(tokens_a)
    out_b = list(tokens_b)
    limit = min(len(out_a), len(out_b))
    for i in range(limit):
        a_masked = is_masked_token(out_a[i])
        b_masked = is_masked_token(out_b[i])
        if a_masked and not b_masked and _mask_matches_clean(out_a[i], out_b[i]):
            out_a[i] = _norm_word(out_b[i])
        elif b_masked and not a_masked and _mask_matches_clean(out_b[i], out_a[i]):
            out_b[i] = _norm_word(out_a[i])
    norm_a = [_norm_word(t) or "mask" for t in out_a if _norm_word(t) or is_masked_token(t)]
    norm_b = [_norm_word(t) or "mask" for t in out_b if _norm_word(t) or is_masked_token(t)]
    return norm_a, norm_b


def cluster_similarity(lines_a: list[str], lines_b: list[str]) -> float:
    """Similarity `0..100` between two cleaned texts, tolerating censor masks while separating cuts from full songs."""
    if not lines_a or not lines_b:
        return 0.0
    max_lines = max(len(lines_a), len(lines_b))
    if abs(len(lines_a) - len(lines_b)) > max(3, round(0.20 * max_lines)):
        return 0.0
    toks_a = [tok for ln in lines_a for tok in _TOKEN_RE.findall(ln)]
    toks_b = [tok for ln in lines_b for tok in _TOKEN_RE.findall(ln)]
    if not toks_a or not toks_b:
        return 0.0
    if len(lines_a) == len(lines_b):
        norm_a: list[str] = []
        norm_b: list[str] = []
        for la, lb in zip(lines_a, lines_b, strict=True):
            ua, ub = _unmask_tokens_against(_TOKEN_RE.findall(la), _TOKEN_RE.findall(lb))
            norm_a.extend(ua)
            norm_b.extend(ub)
    else:
        norm_a, norm_b = _unmask_tokens_against(toks_a, toks_b)
    return float(fuzz.ratio(" ".join(norm_a), " ".join(norm_b)))


def norm_hash_of(lines_text: list[str]) -> str:
    tokens: list[str] = []
    for ln in lines_text:
        for tok in _TOKEN_RE.findall(ln):
            if is_masked_token(tok):
                tokens.append("*")
            elif nw := _norm_word(tok):
                tokens.append(nw)
    return hashlib.sha256(" ".join(tokens).encode("utf-8")).hexdigest()[:32]


def _try_match_masked_tokens(timed_toks: list[str], clean_toks: list[str]) -> tuple[dict[int, str], float] | None:
    """Pair masked words in `timed_toks` with uncensored words in `clean_toks`, tolerating neighbor spelling variants."""
    if not timed_toks or not clean_toks:
        return None
    if len(timed_toks) == len(clean_toks):
        replaced: dict[int, str] = {}
        unmasked_scores: list[float] = []
        for idx, (t_tok, c_tok) in enumerate(zip(timed_toks, clean_toks, strict=True)):
            if is_masked_token(t_tok):
                if is_masked_token(c_tok) or not _mask_matches_clean(t_tok, c_tok):
                    return None
                replaced[idx] = _adopt_clean_word(t_tok, c_tok)
            else:
                nt, nc = _norm_word(t_tok), _norm_word(c_tok)
                if not nt and not nc:
                    continue
                if nt == nc:
                    unmasked_scores.append(100.0)
                else:
                    sim = float(fuzz.ratio(nt, nc))
                    if sim < 78.0:
                        return None
                    unmasked_scores.append(sim)
        if not replaced:
            return None
        avg_sim = sum(unmasked_scores) / len(unmasked_scores) if unmasked_scores else 90.0
        return replaced, avg_sim

    t_keys = ["*" if is_masked_token(t) else _norm_word(t) for t in timed_toks]
    c_keys = ["*" if is_masked_token(c) else _norm_word(c) for c in clean_toks]
    unmasked_t = " ".join(k for k in t_keys if k and k != "*")
    unmasked_c = " ".join(k for k in c_keys if k and k != "*")
    if unmasked_t and unmasked_c and fuzz.ratio(unmasked_t, unmasked_c) < 82.0:
        return None
    matcher = difflib.SequenceMatcher(a=t_keys, b=c_keys, autojunk=False)
    replaced_var: dict[int, str] = {}
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            continue
        if (i2 - i1) == (j2 - j1):
            for off in range(i2 - i1):
                ti, cj = i1 + off, j1 + off
                if is_masked_token(timed_toks[ti]):
                    if is_masked_token(clean_toks[cj]) or not _mask_matches_clean(timed_toks[ti], clean_toks[cj]):
                        return None
                    replaced_var[ti] = _adopt_clean_word(timed_toks[ti], clean_toks[cj])
    for idx, t_tok in enumerate(timed_toks):
        if is_masked_token(t_tok) and idx not in replaced_var:
            return None
    if not replaced_var:
        return None
    base_sim = float(fuzz.ratio(unmasked_t, unmasked_c)) if (unmasked_t and unmasked_c) else 85.0
    return replaced_var, base_sim


def uncensor_text_lines(lines_text: list[str], clean_lines: list[str]) -> list[str]:
    """Uncensor masked tokens inside plain `lines_text` of a `LyricText` cluster before building timings or running GPU `MMS_FA`."""
    if not lines_text or not clean_lines or not has_censor_masks(lines_text):
        return lines_text
    pseudo_timed: list[dict[str, object]] = [{"t": idx * 1000, "text": ln} for idx, ln in enumerate(lines_text)]
    grafted = graft_clean_words_onto_timing(pseudo_timed, clean_lines)
    return [str(item.get("text") or "") for item in grafted]


def graft_clean_words_onto_timing(
    lines_json: list[dict[str, object]],
    clean_lines: list[str],
) -> list[dict[str, object]]:
    """Replace masked tokens (`f***`, `************`, `n***a`, `б***`) inside timed `lines_json` using `clean_lines`,
    even when `lines_json` and `clean_lines` differ in total line count or minor punctuation/spelling."""
    if not lines_json or not clean_lines:
        return lines_json
    m_len = len(lines_json)
    n_len = len(clean_lines)
    clean_tok_list = [ln.split() for ln in clean_lines]

    out: list[dict[str, object]] = []
    for li, item in enumerate(lines_json):
        raw_text = str(item.get("text") or "")
        if not has_censor_masks([raw_text]):
            out.append(item)
            continue
        timed_toks = raw_text.split()
        expected_ci = round(li * (n_len - 1) / max(1, m_len - 1)) if n_len > 1 else 0

        best_replaced: dict[int, str] | None = None
        best_rank = -1e9
        if m_len == n_len and not has_censor_masks([clean_lines[li]]):
            direct = _try_match_masked_tokens(timed_toks, clean_tok_list[li])
            if direct is not None:
                best_replaced, best_rank = direct[0], direct[1] + 25.0

        if best_replaced is None:
            for ci, c_toks in enumerate(clean_tok_list):
                matched = _try_match_masked_tokens(timed_toks, c_toks)
                if matched is None:
                    continue
                pos_penalty = abs(ci - expected_ci) / max(1, n_len) * 20.0
                rank = matched[1] - pos_penalty
                if rank > best_rank:
                    best_rank = rank
                    best_replaced = matched[0]

        if not best_replaced:
            out.append(item)
            continue

        cloned = copy.deepcopy(item)
        new_line_toks = [best_replaced.get(idx, tok) for idx, tok in enumerate(timed_toks)]
        cloned["text"] = " ".join(new_line_toks)
        words_raw = cloned.get("words")
        if isinstance(words_raw, list) and words_raw:
            span_groups: list[list[dict[str, object]]] = []
            cur_group: list[dict[str, object]] = []
            for w_item in words_raw:
                if not isinstance(w_item, dict):
                    continue
                cur_group.append(w_item)
                if not bool(w_item.get("part")):
                    span_groups.append(cur_group)
                    cur_group = []
            if cur_group:
                span_groups.append(cur_group)
            if len(span_groups) == len(timed_toks):
                rebuilt_words: list[dict[str, object]] = []
                for idx, grp in enumerate(span_groups):
                    clean_word = best_replaced.get(idx)
                    if clean_word is None:
                        rebuilt_words.extend(grp)
                    else:
                        first_w, last_w = grp[0], grp[-1]
                        old_last = str(last_w.get("text") or "")
                        trailing = " " if old_last.endswith(" ") else ""
                        merged_w: dict[str, object] = {"t": first_w.get("t"), "text": f"{clean_word}{trailing}"}
                        if "end" in last_w:
                            merged_w["end"] = last_w["end"]
                        rebuilt_words.append(merged_w)
                cloned["words"] = rebuilt_words
        out.append(cloned)
    return out
