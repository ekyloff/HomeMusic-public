"""Lyrics: lines that are not the song, and words hidden by censorship."""

from __future__ import annotations

import asyncio
import logging
import re
from collections import defaultdict
from typing import Any

from rapidfuzz import fuzz
from sqlalchemy import func, literal_column, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.errors import EXTERNAL_ERRORS
from app.library import files as library_files
from app.lyrics import parse
from app.lyrics import service as lyrics_
from app.lyrics.providers import TITLES as SOURCES
from app.models.base import utcnow
from app.models.library import Track, TrackAudioAnalysis, TrackFile
from app.models.lyrics import Lyrics
from app.tidy import ai, ai_queue, kind_common, kind_lyrics, kinds, lyric_requests, profanity, rules
from app.tidy.scan_subjects import (
    albums_of,
    track_show,
    with_open_proposal,
)

log = logging.getLogger(__name__)


def _said(text: str) -> str:
    """A line as it is compared across the sources of a text: its words alone, in one case."""
    return " ".join(re.findall(r"\w+", text.casefold()))


def _found_lyric_line(line: str, other_lines: list[str], whole: str) -> bool:
    return bool(line and (f" {line} " in whole or (
        len(line.split()) >= 4 and any(fuzz.ratio(line, other, score_cutoff=91) for other in other_lines)
    )))


def _lyric_lookup_key(track_id: int, state: dict[str, Any]) -> dict[str, Any]:
    return {"id": track_id, **state, "refresh_week": utcnow().date().toordinal() // 7}


def _extract_lines(plain: str | None, line_texts: object) -> list[str]:
    if isinstance(line_texts, list) and line_texts:
        return [str(x or "") for x in line_texts]
    return list((plain or "").splitlines())


def _scan_junk_text_batch(batch: list[tuple[int, str]]) -> list[int]:
    return [tid for tid, text in batch if rules.lyric_junk(text.splitlines())]


def _scan_masks_text_batch(batch: list[tuple[int, str]]) -> list[int]:
    return [tid for tid, text in batch if any(rules.masks(line) for line in text.splitlines())]


async def _find_candidate_lyric_ids(
    s: AsyncSession,
    track_ids: set[int] | None,
    skip_ids: set[int],
    *,
    mode: str,
    batch_size: int = 2500,
) -> list[int]:
    """Fast scan over `Lyrics.search_text` / `plain` (avoiding decoding 16k+ karaoke JSONBs in SQL).
    Falls back to `lines_json` only for rows where both `search_text` and `plain` are NULL."""
    base = select(Lyrics.track_id, Lyrics.plain, Lyrics.search_text).where(
        Lyrics.kind != "none",
        ~select(TrackFile.id).where(
            TrackFile.track_id == Lyrics.track_id, kind_lyrics.waiting_for_fingerprint(),
        ).exists(),
    )
    text_expr = func.coalesce(func.nullif(Lyrics.plain, ""), Lyrics.search_text)
    if mode == "masks":
        base = base.where(
            text_expr.is_(None)
            | text_expr.op("~")("[*✱]")
            | text_expr.op("~*")("(?:цензура|censored|бип|beep|bleep|пи+-и+)")
        )
    else:
        base = base.where(
            text_expr.is_(None)
            | text_expr.op("~")(r"[:：@]|\.[A-Za-zА-Яа-яЁё]{2}")
            | text_expr.op("~*")(
                r"(?:https?://|www\.|t\.me/|contributors?|embed|you might also like|get tickets|see .{2,40} live"
                r"|lyrics|paroles|текст песни|перевод песни|musixmatch|lyricfind|translations?"
                r"|подпис|subscribe|лайк|like and|репост|донат|donat|patreon|boosty|instagram|инстаграм"
                r"|вконтакт|telegram|телеграм|youtube|ютуб|tiktok|тикток|канал|channel"
                r"|спонсор|реклам|промокод|promo ?code|sponsor|скача|download|бесплатн|\bvk\b)"
            )
        )

    scanner = _scan_masks_text_batch if mode == "masks" else _scan_junk_text_batch
    hit_ids: list[int] = []
    null_text_ids: list[int] = []

    async def _scan_text_batch(text_batch: list[tuple[int, str]]) -> None:
        if not text_batch:
            return
        if len(text_batch) > 100:
            hit_ids.extend(await asyncio.to_thread(scanner, text_batch))
        else:
            hit_ids.extend(scanner(text_batch))

    if track_ids is not None:
        if track_ids:
            text_batch: list[tuple[int, str]] = []
            for raw_tid, plain, stext in (await s.execute(base.where(Lyrics.track_id.in_(track_ids)))).all():
                tid = int(raw_tid)
                if tid in skip_ids:
                    continue
                txt = plain if plain else stext
                if txt is None:
                    null_text_ids.append(tid)
                elif txt:
                    text_batch.append((tid, txt))
            await _scan_text_batch(text_batch)
    else:
        last_id = 0
        while True:
            chunk = (await s.execute(
                base.where(Lyrics.track_id > last_id).order_by(Lyrics.track_id).limit(batch_size)
            )).all()
            if not chunk:
                break
            last_id = int(chunk[-1][0])
            text_batch = []
            for raw_tid, plain, stext in chunk:
                tid = int(raw_tid)
                if tid in skip_ids:
                    continue
                txt = plain if plain else stext
                if txt is None:
                    null_text_ids.append(tid)
                elif txt:
                    text_batch.append((tid, txt))
            await _scan_text_batch(text_batch)
            await asyncio.sleep(0)

    if null_text_ids:
        line_texts_expr = func.jsonb_path_query_array(Lyrics.lines_json, literal_column("'$[*].text'::jsonpath"))
        for start in range(0, len(null_text_ids), 500):
            rows = (await s.execute(
                select(Lyrics.track_id, Lyrics.plain, line_texts_expr)
                .where(Lyrics.track_id.in_(null_text_ids[start : start + 500]))
            )).all()
            fallback_batch = [(int(tid), "\n".join(_extract_lines(plain, lt))) for tid, plain, lt in rows]
            hit_ids.extend(scanner(fallback_batch))
    return hit_ids


async def find_lyrics(
    s: AsyncSession,
    budget: ai.Budget | None,
    track_ids: set[int] | None = None,
    *,
    pause_s: float = 0.0,
    defer_ai: bool = False,
) -> int:
    """The lines of a text that are not the song. An address, a site's own line — by rule, sure. A line that only
    looks like a call to subscribe or an advert («TikTok», «реклама», «подписка») is first laid against the other
    sources of the text of the song: found there, it is sung («И рекламные погаснут огни») and nothing is proposed
    of it; absent from a source that has the rest of the song, it may be a site's own. The AI can propose removal
    for review. A line no other source tells about is not proposed: the AI
    alone took sung lines for adverts nearly every time. A text whose
    sources are not looked at yet waits for them: the look-through of the whole library queues it to be read in the
    background (`lyric_sources`); looked at once, until it changes. One proposal of a text: all its lines."""

    busy = await with_open_proposal(s, "lyrics", track_ids)
    waiting = await kind_lyrics.lyrics_waiting(s, track_ids)
    skip = set(waiting) | {sid for st, sid in busy if st == "track"}
    cand_ids = await _find_candidate_lyric_ids(s, track_ids, skip, mode="junk")
    if not cand_ids:
        return 0
    texts: dict[int, Lyrics] = {}
    for start in range(0, len(cand_ids), 500):
        for row in await s.scalars(select(Lyrics).where(Lyrics.track_id.in_(cand_ids[start : start + 500]))):
            texts[row.track_id] = row
    found: dict[int, tuple[list[str], list[rules.Junk]]] = {}
    for tid, row in texts.items():
        lines = kind_common.text_lines(row)
        if junk := rules.lyric_junk(lines):
            found[tid] = (lines, junk)
    if not found:
        return 0
    tracks = {t.id: t for t in (await s.execute(select(Track).where(Track.id.in_(list(found))))).scalars()}
    files = await library_files.mains(s, list(found))
    states = await kind_lyrics.lyrics_states(s, tracks, texts, files)

    # the suspect lines laid against the other sources of the song
    sung: dict[int, set[int]] = defaultdict(set)  # found in another source: part of the song
    absent: dict[int, dict[int, list[dict[str, Any]]]] = defaultdict(lambda: defaultdict(list))
    looked: set[int] = set()
    weak_of = {tid: [j.index for j in junk if not j.sure] for tid, (_, junk) in found.items()}
    questions = [_lyric_lookup_key(tid, states[tid])
                 for tid, weak in weak_of.items() if weak and tid in tracks]
    todo = await ai.unasked(s, "lyrics-sources", questions)
    if track_ids is None or defer_ai:  # read external lyric sources in background, never stalling scan or real-time ingest
        await lyric_requests.request(s, {q["id"] for q in todo})
        todo = []
    for idx, q in enumerate(todo):
        if idx > 0 and pause_s > 0:
            await asyncio.sleep(pause_s)
        tid = q["id"]
        lines, _ = found[tid]
        try:
            others = await lyrics_.candidates(s, tracks[tid])
        except (*EXTERNAL_ERRORS, ValueError) as e:  # a source away: looked at again next time
            log.info("tidy: the lyrics sources of %s failed: %r", tid, e)
            continue
        ours = {i: _said(x) for i, x in enumerate(lines) if _said(x)}
        rest = [w for i, w in ours.items() if i not in weak_of[tid]]
        for f in others:
            if f.source == texts[tid].source:
                continue
            theirs = [_said(line) for line in parse.plain_of(f.lines, f.plain).splitlines()]
            whole = " " + " ".join(line for line in theirs if line) + " "
            if not whole.strip():
                continue
            for i in weak_of[tid]:
                if _found_lyric_line(ours.get(i, ""), theirs, whole):
                    sung[tid].add(i)
                    continue
                prev_line = next((ours[k] for k in range(i - 1, -1, -1) if k in ours), None)
                next_line = next((ours[k] for k in range(i + 1, len(lines)) if k in ours), None)
                boundary_matches = (
                    (f" {prev_line} {next_line} " in whole)
                    if (prev_line is not None and next_line is not None)
                    else whole.startswith(f" {next_line} ")
                    if next_line is not None
                    else whole.endswith(f" {prev_line} ")
                    if prev_line is not None
                    else False
                )
                if boundary_matches and rest and sum(f" {w} " in whole for w in rest) * 2 >= len(rest):
                    absent[tid][i].append({"source": f.source, "variant_id": f.variant_id})
        for i in sung[tid]:
            absent[tid].pop(i, None)
        looked.add(tid)
        await ai.mark_asked(s, "lyrics-sources", [q])
    confirmed: dict[int, tuple[set[int], bool, str]] = {}
    if budget is not None:
        asked_tids: list[int] = []
        asked = []
        for tid in looked:
            lines, _ = found[tid]
            weak = [i for i in weak_of[tid] if i not in sung[tid]]
            if not weak:
                continue
            near = sorted({k for i in weak for k in range(max(0, i - 2), min(len(lines), i + 3))})
            asked_tids.append(tid)
            asked.append({"id": tid, "lines": {str(k): lines[k] for k in near}, "suspects": weak,
                          "compared": dict(absent[tid])})
        if defer_ai and asked:
            await ai_queue.enqueue(s, "lyrics", [
                ("track", tid, item, {"state": states[tid], "absent": {str(k): v for k, v in absent[tid].items()}})
                for tid, item in zip(asked_tids, asked, strict=True)
            ])
        else:
            for item in await ai.ask(s, budget, "lyrics", asked):
                tid = item["id"]
                # only a line the sources showed to be the site's own: what the AI says of one nothing tells apart from
                # the song is no proposal — on the server it wanted «Канализационный люк — моя дверь» gone
                drop = {int(i) for i in item.get("drop") or [] if isinstance(i, int) and i in absent[tid]}
                if not item.get("sure"):
                    continue
                if drop:
                    confirmed[tid] = (drop, False, str(item.get("why") or "Не часть песни"))
    albums = await albums_of(s, tracks.values())
    n = 0
    for track_id, (lines, junk) in found.items():
        strong = {j.index for j in junk if j.sure}
        more, sure, why = confirmed.get(track_id, (set(), True, ""))
        drop = sorted(strong | more)
        if not drop or track_id not in tracks:
            continue
        by = "ai" if more else "rule"
        why = why if more else "Ссылки и строки сайта"
        n += await kinds.offer(
            s, kind="lyrics", subject_type="track", subject_id=track_id, was=states[track_id],
            to={"drop": drop}, show=track_show(tracks[track_id], albums, title=tracks[track_id].title,
                                                lines=[lines[i] for i in drop],
                                                evidence=[{"line": i, "sources": absent[track_id][i]} for i in more]),
            by=by, sure=sure if more else True, why=why)
    return n


# a text's sources read for its censored words, once a week while it stays as it is; «-2»: every text read anew when
# a source's word in a bare mask and the AI's choice among the censored words became sure (2026.12)
UNCENSOR_LOOKUP = "uncensor-sources-2"


_BLEEP_WORDS = frozenset({"beep", "bleep", "бип", "цензура", "censored"})


async def find_uncensored(
    s: AsyncSession,
    budget: ai.Budget | None,
    track_ids: set[int] | None = None,
    *,
    pause_s: float = 0.0,
    defer_ai: bool = False,
) -> int:
    """Words hidden by censorship («б***ь», «[цензура]»), put back — sure wherever something tells the word:

    1. the mask itself: one censored word alone fits it letter for letter («f*ck», «mother****er», «с*ка» —
       `profanity.only_fit`); no source, no AI, no request;
    2. another source of the text with the same line whole: sure when the word fits letter for letter where the
       mask shows letters, or is one of the censored words (a bare «****» hides «nigga» in it), or two sources say it;
    3. the AI, for what is left: of a mask several censored words fit («пиз**», «s**t») it chooses by the line —
       sure when it is sure of one of them; a word a source put in that is no censored word («Fake ****» → «True's»)
       it confirms or not. A guess outside the censored words is never sure: a person decides.

    The library's old texts that need their sources wait for them (`lyric_sources`, «Ждём данных»): a text the
    mask tells whole is put right at once. Sources are looked at once a week while the text stays as it is."""

    busy = await with_open_proposal(s, "lyrics", track_ids)
    waiting = await kind_lyrics.lyrics_waiting(s, track_ids)
    skip = set(waiting) | {sid for st, sid in busy if st == "track"}
    cand_ids = await _find_candidate_lyric_ids(s, track_ids, skip, mode="masks")
    if not cand_ids:
        return 0
    lyrics_rows: dict[int, Lyrics] = {}
    for start in range(0, len(cand_ids), 500):
        for row in await s.scalars(select(Lyrics).where(Lyrics.track_id.in_(cand_ids[start : start + 500]))):
            lyrics_rows[row.track_id] = row
    found: dict[int, tuple[Lyrics, list[str], dict[int, list[str]]]] = {}
    for tid, row in lyrics_rows.items():
        lines = kind_common.text_lines(row)
        if hidden := {i: m for i, line in enumerate(lines) if (m := rules.masks(line))}:
            found[tid] = (row, lines, hidden)
    if not found:
        return 0
    tracks = {t.id: t for t in await s.scalars(select(Track).where(Track.id.in_(found)))}
    files = await library_files.mains(s, list(found))
    states = await kind_lyrics.lyrics_states(s, tracks, {i: found[i][0] for i in tracks}, files)

    whisper_lines_by_track: dict[int, list[str]] = {}
    if found:
        w_rows = (await s.execute(
            select(TrackAudioAnalysis.track_id, TrackAudioAnalysis.transcript_json)
            .join(TrackFile, TrackFile.uid == TrackAudioAnalysis.file_uid)
            .where(TrackFile.main.is_(True), TrackAudioAnalysis.track_id.in_(list(found)),
                   TrackAudioAnalysis.transcript_json.is_not(None))
        )).all()
        for tid, tjson in w_rows:
            if isinstance(tjson, list):
                whisper_lines_by_track[tid] = [
                    str(item.get("text") or "") for item in tjson if isinstance(item, dict) and item.get("text")
                ]

    # a line → (its words, sure, who told them)
    fixes: dict[int, dict[int, tuple[list[str], bool, str]]] = defaultdict(dict)
    evidence: dict[int, dict[int, list[dict[str, Any]]]] = defaultdict(lambda: defaultdict(list))
    disagreements: dict[int, set[int]] = defaultdict(set)
    for tid, (_row, lines, hidden) in found.items():
        w_lines = whisper_lines_by_track.get(tid, [])
        for i, masks in hidden.items():
            words = [w for m in masks if (w := profanity.only_fit(m))]
            if len(words) == len(masks):
                fixes[tid][i] = (words, True, "mask")
                evidence[tid][i].append({"source": "mask", "variant_id": None})
            elif w_lines and (u := rules.unmask(lines[i], w_lines)) and len(u.words) == len(masks) and (
                not any(rules.is_mask(w) or w.casefold() in _BLEEP_WORDS for w in u.words)
                and all(profanity.known(w) for w in u.words)
            ):
                fixes[tid][i] = (list(u.words), u.strict, "whisper")
                evidence[tid][i].append({"source": "whisper", "variant_id": None})

    left = [tid for tid, (_, _, hidden) in found.items() if tid in tracks and set(hidden) - set(fixes[tid])]
    todo = await ai.unasked(s, UNCENSOR_LOOKUP, [_lyric_lookup_key(tid, states[tid]) for tid in left])
    if track_ids is None or defer_ai:  # read external lyric sources in background, never stalling scan or real-time ingest
        await lyric_requests.request(s, {q["id"] for q in todo})
        for q in todo:  # proposed of once its sources are read: whole, not a part now and the rest later
            fixes.pop(q["id"], None)
        todo = []
    told_by: dict[tuple[int, int], set[str]] = defaultdict(set)
    for idx, q in enumerate(todo):
        if idx > 0 and pause_s > 0:
            await asyncio.sleep(pause_s)
        tid = q["id"]
        _row, lines, hidden = found[tid]
        try:
            others = await lyrics_.candidates(s, tracks[tid])
        except (*EXTERNAL_ERRORS, ValueError) as e:  # a source away: asked again next time
            log.info("tidy: the lyrics sources of %s failed: %r", tid, e)
            continue
        for f in others:
            theirs = parse.plain_of(f.lines, f.plain).split("\n")
            aligned = rules.unmask_aligned(lines, theirs, set(hidden))
            for i, masks in hidden.items():
                if (prior := fixes[tid].get(i)) and prior[2] == "mask":
                    continue
                u = aligned.get(i)
                if not (u and len(u.words) == len(masks)
                        and not any(rules.is_mask(w) or w.casefold() in _BLEEP_WORDS for w in u.words)
                        and all(profanity.known(w) for m, w in zip(masks, u.words, strict=True) if rules.is_marker(m))):
                    continue
                if prior:
                    if [w.casefold() for w in prior[0]] != [w.casefold() for w in u.words]:
                        disagreements[tid].add(i)
                        continue
                    if f.source not in told_by[(tid, i)]:  # two sources say it: sure
                        fixes[tid][i] = (prior[0], True, prior[2])
                else:
                    sure = ((u.strict and all(not rules.is_marker(m) and any(c.isalpha() for c in m) for m in masks))
                            or all(profanity.known(w) for w in u.words))
                    fixes[tid][i] = (list(u.words), sure, f.source)
                told_by[(tid, i)].add(f.source)
                evidence[tid][i].append({"source": f.source, "variant_id": f.variant_id})
        await ai.mark_asked(s, UNCENSOR_LOOKUP, [q])
    if budget is not None:
        # what is left: a mask several censored words fit, or one that shows a letter (a bare «***» or «(beep)» it
        # would only guess); and a source's word to confirm
        asked: list[tuple[int, int]] = []
        qs = []
        for q in todo:
            tid = q["id"]
            _row, lines, hidden = found[tid]
            for i, masks in hidden.items():
                prior = fixes[tid].get(i)
                if prior and (prior[1] or i in disagreements[tid]):
                    continue
                if not prior and not all(not rules.is_marker(m) and any(c.isalpha() for c in m) for m in masks):
                    continue
                item: dict[str, Any] = {"id": len(asked), "artist": tracks[tid].artist, "title": tracks[tid].title,
                                        "line": lines[i], "masks": masks, "context": lines[max(0, i - 2):i + 3]}
                if prior:
                    item["from_source"] = prior[0]
                elif any(choices := [list(profanity.fits_of(m)) for m in masks]):
                    item["candidates"] = choices
                qs.append(item)
                asked.append((tid, i))
        if defer_ai and qs:
            await ai_queue.enqueue(s, "uncensor", [
                ("track", tid, item, {"line_idx": line_idx, "state": states[tid],
                                      "prior": list(fixes[tid][line_idx][0]) if line_idx in fixes[tid] else None})
                for item, (tid, line_idx) in zip(qs, asked, strict=True)
            ])
        else:
            for item in await ai.ask(s, budget, "uncensor", qs):
                tid, i = asked[item["id"]]
                words = [str(w).strip() for w in item.get("words") or []]
                masks = found[tid][2][i]
                if (len(words) != len(masks)
                        or not all(rules.fits(m, w) for m, w in zip(masks, words, strict=True))
                        or any(rules.is_mask(w) or w.casefold() in _BLEEP_WORDS for w in words)
                        or not all(profanity.known(w) for m, w in zip(masks, words, strict=True) if rules.is_marker(m))):
                    continue
                sure = bool(item.get("sure"))
                if prior := fixes[tid].get(i):  # a source's word: the AI confirms it, or it stays for a person
                    if sure and [w.casefold() for w in words] == [w.casefold() for w in prior[0]]:
                        fixes[tid][i] = (prior[0], True, prior[2])
                        evidence[tid][i].append({"source": "ai", "variant_id": None})
                    continue
                chosen = sure and all(w.casefold() in profanity.fits_of(m) for m, w in zip(masks, words, strict=True))
                fixes[tid][i] = (words, chosen, "ai")
                evidence[tid][i].append({"source": "ai", "variant_id": None})
    albums = await albums_of(s, tracks.values())
    n = 0
    for tid, fixed in fixes.items():
        _row, lines, hidden = found[tid]
        fixed = {i: f for i, f in fixed.items() if rules.put_words(lines[i], f[0]) != lines[i]}
        if not fixed:
            continue
        sources = {src for _, _, src in fixed.values()}
        named = [SOURCES.get(x, x) for x in sorted(sources - {"ai", "mask"})]
        if sources == {"ai"}:
            why = "Восстановил ИИ по маске"
        else:
            parts = ([f"без цензуры в {', '.join(named)}"] if named else []) + (
                ["по маске подходит одно слово"] if "mask" in sources else []) + (
                ["восстановил ИИ"] if "ai" in sources else [])
            why = " и ".join(parts)
            why = why[:1].upper() + why[1:]
        if disagreements[tid]:
            why = f"Варианты текста расходятся. Предложены слова из {', '.join(named)}"
        sure = not disagreements[tid] and all(line_sure for _, line_sure, _ in fixed.values())
        label = {"ai": "ИИ", "mask": "По маске", "whisper": "По вокалу"}
        pairs = [{"was": lines[i], "to": rules.put_words(lines[i], words), "source": label.get(src) or SOURCES.get(src, src)}
                 for i, (words, _, src) in sorted(fixed.items())]
        n += await kinds.offer(
            s, kind="uncensor", subject_type="track", subject_id=tid, was=states[tid],
            to={"replace": {str(i): words for i, (words, _, _) in sorted(fixed.items())}},
            show=track_show(tracks[tid], albums, title=tracks[tid].title, pairs=pairs,
                             coverage={"fixed": len(fixed), "total": len(hidden)},
                             evidence=[{"line": i, "sources": sources, "conflict": i in disagreements[tid]}
                                       for i, sources in sorted(evidence[tid].items())]),
            by="ai" if "ai" in sources else "rule", sure=sure, why=why)
    return n
