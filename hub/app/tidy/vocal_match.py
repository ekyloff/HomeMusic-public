"""Two-stage verification of stored lyrics against Whisper vocal transcripts.

Stage 1 (pure math, zero LLM cost):
- Strips known Whisper YouTube-subtitle hallucinations («Субтитры сделал DimaTorzok», «ご視聴ありがとうございました», …).
- Computes short-side n-gram containment (character 4-grams for Latin/Cyrillic; space-stripped character 2-grams for
  CJK), which tolerates partial Whisper coverage (VAD cuts/repeats) and phonetic transcription typos.
- Clearly matching (`>= 0.40`) or unusable/hallucinated transcripts never trigger `wrong_lyrics`.
- Clearly mismatched same-script pairs (`< 0.14`) trigger `wrong_lyrics` directly.

Stage 2 (batched LLM arbiter, cached in `TidyAsked`):
- Only the narrow grey zone (`0.14 .. 0.40`, or cross-script CJK such as Romaji lyrics vs Japanese Whisper) is sent to
  `ai.ask(..., "vocal_lyrics", ...)` to distinguish «same song with noisy vocals» from «wrong song / different version /
  ad-spam».
"""

from __future__ import annotations

import logging
import re

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.lyrics import archive, parse
from app.lyrics.vocal_math import (
    MIN_VOCAL_RATIO_WRONG,
    MIN_WHISPER_TOKENS,
    MIN_WHISPER_UNIQUE,
    SIMILARITY_SAME,
    SIMILARITY_WRONG,
    MatchBucket,
    classify_match,
    is_hallucination_line,
    is_looping_hallucination,
    is_whisper_usable,
    strip_whisper_hallucinations,
    vocal_lyrics_similarity,
)
from app.models.library import Track, TrackAudioAnalysis
from app.models.lyrics import Lyrics
from app.models.tidy import TidyProposal
from app.tidy import ai, kind_common, kinds
from app.tidy.scan_subjects import albums_of, track_show, with_open_proposal

__all__ = [
    "MIN_VOCAL_RATIO_WRONG",
    "MIN_WHISPER_TOKENS",
    "MIN_WHISPER_UNIQUE",
    "SIMILARITY_SAME",
    "SIMILARITY_WRONG",
    "MatchBucket",
    "classify_match",
    "is_hallucination_line",
    "is_looping_hallucination",
    "is_whisper_usable",
    "reconcile_wrong_lyrics",
    "strip_whisper_hallucinations",
    "vocal_lyrics_similarity",
]

log = logging.getLogger(__name__)

_FALSE_WRONG_LYRICS_WHY_RE = re.compile(
    r"текст\s+не\s+распознан"
    r"|whisper\s+(?:выдал\s+служебный|выдаёт\s+в\s+основном|распознал\s+в\s+основном"
    r"|распознал\s+только\s+повтор|сильно\s+искажён|слышит\s+те\s+же\s+слова)"
    r"|в\s+конце\s+whisper\s+звучит\s+реклама"
    r"|есть\s+в\s+whisper"
    r"|сохранённый\s+текст\s*[—–-]\s*ромадзи",
    re.I,
)


def _transcript_texts(transcript_json: object) -> list[str]:
    if not isinstance(transcript_json, list):
        return []
    return [str(item.get("text") or "") for item in transcript_json if isinstance(item, dict) and item.get("text")]


def _verdict_why(verdict: str, reason: str, pct: int) -> str:
    prefix = {
        "wrong_song": "Другая песня или заглушка вместо текста",
        "different_version": "Другая версия песни или заметно отличается куплет",
        "has_ads": "В тексте посторонний мусор/реклама",
    }.get(verdict, f"Текст не совпадает с вокалом (сходство {pct}%)")
    detail = reason.strip()
    if detail:
        return f"{prefix}: {detail}"[:290]
    return prefix


async def reconcile_wrong_lyrics(s: AsyncSession, budget: ai.Budget | None) -> tuple[int, int]:
    """Audit open `wrong_lyrics` proposals and arbitrate grey-zone tracks via LLM (`task='vocal_lyrics'`).

    Returns `(created_count, dropped_count)`:
    - False open proposals (`same` / `unusable` by math, or cleared as `same` by LLM) are deleted immediately.
    - Confirmed grey-zone mismatches get a `wrong_lyrics` proposal (or an updated AI explanation if already open).
    """
    dropped = 0
    created = 0

    open_rows = (await s.execute(
        select(TidyProposal, Track, Lyrics, TrackAudioAnalysis)
        .join(Track, Track.id == TidyProposal.subject_id)
        .outerjoin(Lyrics, Lyrics.track_id == Track.id)
        .outerjoin(TrackAudioAnalysis, TrackAudioAnalysis.track_id == Track.id)
        .where(TidyProposal.kind == "wrong_lyrics", TidyProposal.state == "open")
    )).all()

    grey_open: dict[int, tuple[TidyProposal, Track, Lyrics, TrackAudioAnalysis, float, list[str], list[str]]] = {}
    open_ids: set[int] = set()
    for prop, track, lyr, analysis in open_rows:
        open_ids.add(track.id)
        if lyr is None or lyr.kind == "none" or analysis is None:
            await s.delete(prop)
            dropped += 1
            continue
        if prop.by == "ai" and prop.why and _FALSE_WRONG_LYRICS_WHY_RE.search(prop.why):
            await s.delete(prop)
            dropped += 1
            continue
        l_lines = kind_common.text_lines(lyr)
        raw_w_lines = _transcript_texts(analysis.transcript_json)
        vr = float(analysis.vocal_ratio) if analysis.vocal_ratio is not None else None
        w_lines = strip_whisper_hallucinations(raw_w_lines) if l_lines and (vr is None or vr >= 0.08) else []
        bucket, score = classify_match(l_lines, raw_w_lines, vocal_ratio=vr, cleaned_w=w_lines)
        if bucket in ("same", "unusable"):
            await s.delete(prop)
            dropped += 1
        elif bucket == "grey":
            grey_open[track.id] = (prop, track, lyr, analysis, score, l_lines, w_lines)

    grey_new: dict[int, tuple[Track, Lyrics, TrackAudioAnalysis, float, list[str], list[str]]] = {}
    if budget is not None and budget.left:
        busy = await with_open_proposal(s, kind="wrong_lyrics")
        analysis_rows = (await s.execute(
            select(TrackAudioAnalysis, Track, Lyrics)
            .join(Track, Track.id == TrackAudioAnalysis.track_id)
            .join(Lyrics, Lyrics.track_id == Track.id)
            .where(
                Lyrics.kind != "none",
                Lyrics.source != "manual",
                TrackAudioAnalysis.vocal_ratio >= 0.08,
                TrackAudioAnalysis.lyrics_match_ratio.is_not(None),
                TrackAudioAnalysis.lyrics_match_ratio < SIMILARITY_SAME,
            )
        )).all()
        for analysis, track, lyr in analysis_rows:
            if track.id in open_ids or ("track", track.id) in busy or track.id in grey_new:
                continue
            l_lines = kind_common.text_lines(lyr)
            raw_w_lines = _transcript_texts(analysis.transcript_json)
            w_lines = strip_whisper_hallucinations(raw_w_lines)
            vr = float(analysis.vocal_ratio) if analysis.vocal_ratio is not None else None
            bucket, score = classify_match(l_lines, raw_w_lines, vocal_ratio=vr)
            if bucket == "grey":
                grey_new[track.id] = (track, lyr, analysis, score, l_lines, w_lines)

    questions: list[dict[str, object]] = []
    for tid, (_, track, _, _, score, l_lines, w_lines) in grey_open.items():
        questions.append({
            "id": tid,
            "artist": track.artist,
            "title": track.title,
            "similarity": score,
            "lyrics": "\n".join(l_lines[:12])[:450],
            "whisper": "\n".join(w_lines[:12])[:450],
        })
    for tid, (track, _, _, score, l_lines, w_lines) in grey_new.items():
        questions.append({
            "id": tid,
            "artist": track.artist,
            "title": track.title,
            "similarity": score,
            "lyrics": "\n".join(l_lines[:12])[:450],
            "whisper": "\n".join(w_lines[:12])[:450],
        })

    if budget is not None and budget.left and questions:
        answers = await ai.ask(s, budget, "vocal_lyrics", questions)
        still_unasked = {int(q["id"]) for q in await ai.unasked(s, "vocal_lyrics", questions)}
        by_id = {int(item["id"]): item for item in answers if isinstance(item.get("id"), int)}

        # Open grey-zone proposals that were actually evaluated by the AI (not in `still_unasked`) and NOT flagged -> same song!
        for tid, (prop, _track, _lyr, _analysis, score, _l_lines, _w_lines) in grey_open.items():
            ans = by_id.get(tid)
            if ans is None:
                if tid not in still_unasked:
                    await s.delete(prop)
                    dropped += 1
                continue
            verdict = str(ans.get("verdict") or "wrong_song")
            prop.by = "ai"
            prop.why = _verdict_why(verdict, str(ans.get("why") or ""), round(score * 100))

        # Newly confirmed grey-zone mismatches -> create `wrong_lyrics` proposals.
        new_tracks = [grey_new[tid][0] for tid in by_id if tid in grey_new]
        albums = await albums_of(s, new_tracks) if new_tracks else {}
        for tid, ans in by_id.items():
            if tid not in grey_new:
                continue
            track, lyr, analysis, score, _l_lines, w_lines = grey_new[tid]
            transcript = analysis.transcript_json if isinstance(analysis.transcript_json, list) else []
            if not transcript:
                continue
            plain_w = parse.plain_of(transcript, None)
            w_variant = await archive.keep(
                s, track.id, "whisper", "word", transcript, plain_w,
                details={"vocal_ratio": float(analysis.vocal_ratio or 0.0)},
            )
            verdict = str(ans.get("verdict") or "wrong_song")
            why = _verdict_why(verdict, str(ans.get("why") or ""), round(score * 100))
            offered = await kinds.offer(
                s,
                kind="wrong_lyrics",
                subject_type="track",
                subject_id=track.id,
                was={"hash": kind_common.text_hash(lyr), "variant_id": lyr.variant_id},
                to={"variant_id": w_variant.id},
                show={
                    **track_show(track, albums),
                    "match_ratio": score,
                    "whisper_preview": "\n".join(w_lines[:4]),
                },
                by="ai",
                sure=False,
                why=why,
            )
            created += offered

    if dropped or created:
        await s.flush()
    return created, dropped
