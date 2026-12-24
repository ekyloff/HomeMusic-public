"""Cut/edit label helpers and repair of full-length tracks falsely truncated by earlier chorus jumps."""

from __future__ import annotations

import re

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import audit
from app.lyrics import archive
from app.mixes import embedder
from app.models.library import SongTrack, Track
from app.models.lyrics import Lyrics, LyricsVariant
from app.models.tidy import TidyProposal

TRUNCATED_DURATION_TOL_S = 8.0
SINGLE_MUTE_MIN_CONFIDENCE = 0.85
_INTENTIONAL_CUT_RE = re.compile(
    r"\b(?:cut|short(?:\s+ver(?:sion)?)?|tv\s*size|tv\s*ver(?:sion)?|radio\s*edit|single\s*edit"
    r"|edit|snippet|preview|intro|outro|interlude|skit|demo|teaser|excerpt|abridged|sped\s*up|tiktok)\b"
    r"|(?:обрез\w*|коротк\w*|укороч\w*|интро|аутро|сниппет|отрывок|фрагмент|радио[\s-]*верси\w*)",
    re.I,
)


def is_intentional_cut(title: str, version: str | None = None, label: str | None = None) -> bool:
    """True when the track's title, version tag, or song-version label already marks it as a cut/short/edit."""
    return any(bool(part and _INTENTIONAL_CUT_RE.search(part)) for part in (title, version, label))


def matches_catalog_duration(track: Track) -> bool:
    """True when the track's actual file duration agrees with its catalog duration within `±8 s` (full-length)."""
    cat = track.catalog if isinstance(track.catalog, dict) else {}
    cat_dur = cat.get("duration_s")
    if isinstance(cat_dur, (int, float)) and cat_dur > 0 and track.duration_s and track.duration_s > 0:
        return abs(float(track.duration_s) - float(cat_dur)) <= TRUNCATED_DURATION_TOL_S
    return False


def filter_censor_hits(hits: list[embedder.VocalCensorHit]) -> list[embedder.VocalCensorHit]:
    """Filter noisy single low-confidence mute dips while keeping all bleeps, multi-hit cuts, and crisp single mutes."""
    if not hits:
        return []
    if len(hits) >= 2 or any(h.kind == "bleep" for h in hits):
        return list(hits)
    return [h for h in hits if float(h.confidence) >= SINGLE_MUTE_MIN_CONFIDENCE]


def trim_where(start_n: int, end_n: int) -> str:
    if start_n > 0 and end_n > 0:
        return "начало и конец"
    if start_n > 0:
        return "начало"
    return "конец"


def trim_phrase(start_n: int, end_n: int) -> str:
    if start_n > 0 and end_n > 0:
        return "обрезаны начало и конец"
    if start_n > 0:
        return "обрезано начало"
    return "обрезан конец"


def fmt_clock(ms: int) -> str:
    sec = max(0, ms // 1000)
    return f"{sec // 60}:{sec % 60:02d}"


def words_to_lines(words: list[embedder.VocalWord]) -> list[dict[str, object]]:
    """Group Whisper word timestamps into readable karaoke lines (break on >= 1.2s pause or ~9 words)."""
    if not words:
        return []
    lines: list[dict[str, object]] = []
    buf: list[embedder.VocalWord] = []

    def flush() -> None:
        if not buf:
            return
        lines.append({
            "t": buf[0].start_ms,
            "text": " ".join(w.w for w in buf),
            "words": [
                {"t": w.start_ms, "end": w.end_ms, "text": f"{w.w} " if i < len(buf) - 1 else w.w}
                for i, w in enumerate(buf)
            ],
        })
        buf.clear()

    for w in words:
        if buf and (w.start_ms - buf[-1].end_ms >= 1200 or len(buf) >= 9):
            flush()
        buf.append(w)
    flush()
    return lines


async def repair_falsely_trimmed_karaoke(s: AsyncSession) -> tuple[int, int]:
    """Safely restore full parent lyrics on full-length tracks whose karaoke was falsely truncated by chorus jumps,
    and drop stale `truncated_audio` proposals on tracks whose duration matches the catalog (`±8 s`)."""
    repaired = 0
    rows = (await s.execute(
        select(Lyrics, LyricsVariant, Track)
        .join(LyricsVariant, LyricsVariant.id == Lyrics.variant_id)
        .join(Track, Track.id == Lyrics.track_id)
        .where(
            LyricsVariant.details["trimmed"].as_boolean().is_(True),
            LyricsVariant.parent_id.is_not(None),
            Lyrics.pinned.is_(False),
        )
    )).all()
    candidates = [(lyr, variant, track) for lyr, variant, track in rows if matches_catalog_duration(track)]
    if candidates:
        cand_tids = list({track.id for _, _, track in candidates})
        parent_ids = list({variant.parent_id for _, variant, _ in candidates if variant.parent_id is not None})
        labels: dict[int, str | None] = {}
        for start in range(0, len(cand_tids), 500):
            labels.update((await s.execute(
                select(SongTrack.track_id, SongTrack.label).where(SongTrack.track_id.in_(cand_tids[start : start + 500]))
            )).all())
        parents: dict[int, LyricsVariant] = {}
        for start in range(0, len(parent_ids), 500):
            for pv in await s.scalars(select(LyricsVariant).where(LyricsVariant.id.in_(parent_ids[start : start + 500]))):
                parents[pv.id] = pv
        for lyr, variant, track in candidates:
            if is_intentional_cut(track.title, track.version, labels.get(track.id)):
                continue
            parent = parents.get(variant.parent_id) if variant.parent_id is not None else None
            if parent is None or parent.track_id != track.id:
                continue
            archive.activate(lyr, parent)
            audit.record(
                s,
                "track",
                track.id,
                category="lyrics",
                kind="lyrics.repaired",
                diff={"variant_id": [variant.id, parent.id]},
                meta={"repaired_from_trimmed": True, "duration_s": track.duration_s},
                reason="Восстановлен полный текст караоке (ошибочная обрезка на полноразмерном треке)",
                actor_kind="rule",
                actor_label="Правило · Наведение порядка",
                ref_type="lyrics_variant",
                ref_id=parent.id,
            )
            repaired += 1
    dropped = 0
    trunc_rows = (await s.execute(
        select(TidyProposal, Track).join(Track, Track.id == TidyProposal.subject_id)
        .where(TidyProposal.kind == "truncated_audio", TidyProposal.state == "open")
    )).all()
    for prop, track in trunc_rows:
        if matches_catalog_duration(track):
            await s.delete(prop)
            dropped += 1
    if repaired or dropped:
        await s.flush()
    return repaired, dropped
