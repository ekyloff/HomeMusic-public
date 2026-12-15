"""Drain `tidy_ai_queue` in cost-efficient batches and turn answers into `TidyProposal` rows."""

from __future__ import annotations

import asyncio
import logging
import re
from collections import defaultdict
from datetime import timedelta

from sqlalchemy import delete, func, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app import host_guard
from app.ai import gpu_arbiter
from app.db import session_scope
from app.events import bus
from app.models.base import utcnow
from app.models.library import Track
from app.models.lyrics import Lyrics
from app.models.tidy import TidyAiQueue
from app.tidy import (
    ai,
    ai_queue,
    autopilot,
    kind_common,
    kinds,
    profanity,
    rules,
    scan_cross_versions,
    scan_lyrics,
    scan_names,
    scan_versions,
)
from app.tidy.scan_subjects import albums_of, track_show, with_open_proposal

log = logging.getLogger(__name__)

_CONTRADICTORY_VER_WHY_RE = re.compile(
    r"разн(?:ые|ых)\s+песн|возможно\s+не\s+тот|не\s+уверен|может\s+быть\s+отдельн|не\s+является\s+верси",
    re.I,
)


async def _apply_answers(
    s: AsyncSession,
    task: str,
    rows: list[TidyAiQueue],
    answers: list[dict[str, object]],
) -> tuple[int, set[str]]:
    if not answers:
        return 0, set()
    by_idx = {idx: row for idx, row in enumerate(rows)}
    tids = {row.subject_id for row in rows if row.subject_type == "track"}
    for row in rows:
        of_id = (row.meta_json or {}).get("of")
        if isinstance(of_id, int):
            tids.add(of_id)
    tracks = {t.id: t for t in await s.scalars(select(Track).where(Track.id.in_(tids)))} if tids else {}
    albums = await albums_of(s, tracks.values()) if tracks else {}
    offered = 0
    touched_areas: set[str] = set()

    if task == "cyrillic":
        busy = await with_open_proposal(s, kind="cyrillic", track_ids=tids) if tids else set()
        for ans in answers:
            idx = ans.get("id")
            if not isinstance(idx, int) or idx not in by_idx or not ans.get("sure"):
                continue
            row = by_idx[idx]
            if row.subject_type != "track":
                continue
            t = tracks.get(row.subject_id)
            if t is None or ("track", t.id) in busy:
                continue
            if name := scan_names._cyrillic_answer(ans, t.title):
                offered += await kinds.offer(
                    s, kind="cyrillic", subject_type="track", subject_id=t.id,
                    was={"name": t.title}, to={"name": name}, show=track_show(t, albums),
                    by="ai", sure=True, why=str(ans.get("why") or "Русское название латиницей"),
                )
                touched_areas.add("cyrillic")
    elif task in ("version", "cross_version"):
        busy = await with_open_proposal(s, kind="version", track_ids=tids) if tids else set()
        for ans in answers:
            idx = ans.get("id")
            if not isinstance(idx, int) or idx not in by_idx:
                continue
            row = by_idx[idx]
            if row.subject_type != "track":
                continue
            t = tracks.get(row.subject_id)
            of_id = (row.meta_json or {}).get("of")
            base = tracks.get(of_id) if isinstance(of_id, int) else None
            if t is None or base is None or ("track", t.id) in busy:
                continue
            raw_why = str(ans.get("why") or "")
            if raw_why and _CONTRADICTORY_VER_WHY_RE.search(raw_why):
                continue
            default_label = str((row.meta_json or {}).get("default_label") or "") if task == "cross_version" else ""
            label = " ".join(str(ans.get("label") or default_label).split())[:64]
            if not label:
                continue
            sure = False if task == "cross_version" else bool(ans.get("sure"))
            why = raw_why or (f"Версия другого исполнителя: {label}" if task == "cross_version" else f"Версия: {label}")
            offered += await kinds.offer(
                s, kind="version", subject_type="track", subject_id=t.id,
                was={"together": False}, to={"of": base.id, "label": label},
                show=scan_versions._version_show(t, base, label, albums) if task == "version" else scan_cross_versions._version_show(t, base, label, albums),
                by="ai", sure=sure, why=why,
            )
            busy.add(("track", t.id))
            touched_areas.add("versions")
    elif task == "vtail":
        busy = await with_open_proposal(s, kind="vtail", track_ids=tids) if tids else set()
        for ans in answers:
            idx = ans.get("id")
            if not isinstance(idx, int) or idx not in by_idx:
                continue
            if ans.get("version") is not True or not ans.get("sure"):
                continue
            row = by_idx[idx]
            if row.subject_type != "track":
                continue
            t = tracks.get(row.subject_id)
            tail = str((row.meta_json or {}).get("tail") or "")
            if t is None or not tail or t.version is not None or ("track", t.id) in busy:
                continue
            offered += await kinds.offer(
                s, kind="vtail", subject_type="track", subject_id=t.id,
                was={"version": None}, to={"version": tail}, show=track_show(t, albums),
                by="ai", sure=True, why=str(ans.get("why") or "Версия записи"),
            )
            touched_areas.add("versions")
    elif task == "lyrics":
        busy = await with_open_proposal(s, kind="lyrics", track_ids=tids) if tids else set()
        lyr_map = {r.track_id: r for r in await s.scalars(select(Lyrics).where(Lyrics.track_id.in_(tids)))} if tids else {}
        for ans in answers:
            idx = ans.get("id")
            if not isinstance(idx, int) or idx not in by_idx or not ans.get("sure"):
                continue
            row = by_idx[idx]
            if row.subject_type != "track":
                continue
            t = tracks.get(row.subject_id)
            lyr = lyr_map.get(row.subject_id)
            if t is None or lyr is None or lyr.kind == "none" or ("track", t.id) in busy:
                continue
            absent_raw = (row.meta_json or {}).get("absent")
            absent_map = absent_raw if isinstance(absent_raw, dict) else {}
            drop_raw = ans.get("drop")
            drop = sorted({int(i) for i in (drop_raw if isinstance(drop_raw, list) else []) if isinstance(i, int) and str(i) in absent_map})
            if not drop:
                continue
            lines = kind_common.text_lines(lyr)
            state = (row.meta_json or {}).get("state")
            if not isinstance(state, dict):
                continue
            offered += await kinds.offer(
                s, kind="lyrics", subject_type="track", subject_id=t.id, was=state,
                to={"drop": drop},
                show=track_show(
                    t, albums, title=t.title,
                    lines=[lines[i] for i in drop if 0 <= i < len(lines)],
                    evidence=[{"line": i, "sources": absent_map[str(i)]} for i in drop],
                ),
                by="ai", sure=False, why=str(ans.get("why") or "Не часть песни"),
            )
            touched_areas.add("lyrics")
    elif task == "uncensor":
        busy = await with_open_proposal(s, kind="uncensor", track_ids=tids) if tids else set()
        lyr_map = {r.track_id: r for r in await s.scalars(select(Lyrics).where(Lyrics.track_id.in_(tids)))} if tids else {}
        grouped: dict[int, dict[int, tuple[list[str], bool, str]]] = defaultdict(dict)
        states_by_track: dict[int, dict[str, object]] = {}
        for ans in answers:
            idx = ans.get("id")
            if not isinstance(idx, int) or idx not in by_idx:
                continue
            row = by_idx[idx]
            if row.subject_type != "track":
                continue
            t = tracks.get(row.subject_id)
            lyr = lyr_map.get(row.subject_id)
            if t is None or lyr is None or lyr.kind == "none" or ("track", t.id) in busy:
                continue
            meta = row.meta_json or {}
            line_idx = meta.get("line_idx")
            state = meta.get("state")
            if not isinstance(line_idx, int) or not isinstance(state, dict):
                continue
            lines = kind_common.text_lines(lyr)
            if not (0 <= line_idx < len(lines)):
                continue
            masks = rules.masks(lines[line_idx])
            words_raw = ans.get("words")
            words = [str(w).strip() for w in (words_raw if isinstance(words_raw, list) else [])]
            if (
                not masks
                or len(words) != len(masks)
                or not all(rules.fits(m, w) for m, w in zip(masks, words, strict=True))
                or any(rules.is_mask(w) or w.casefold() in scan_lyrics._BLEEP_WORDS for w in words)
            ):
                continue
            prior_raw = meta.get("prior")
            if isinstance(prior_raw, list) and len(prior_raw) == len(masks):
                prior_words = [str(w).strip() for w in prior_raw]
                if not (bool(ans.get("sure")) and [w.casefold() for w in words] == [w.casefold() for w in prior_words]):
                    continue
                words = prior_words
                sure = True
            else:
                sure = bool(ans.get("sure")) and all(w.casefold() in profanity.fits_of(m) for m, w in zip(masks, words, strict=True))
            replaced_line = rules.put_words(lines[line_idx], words)
            if replaced_line == lines[line_idx]:
                continue
            grouped[t.id][line_idx] = (words, sure, replaced_line)
            states_by_track[t.id] = state
        for tid, fixed in grouped.items():
            t = tracks[tid]
            lyr = lyr_map[tid]
            lines = kind_common.text_lines(lyr)
            total_masked = sum(1 for ln in lines if rules.masks(ln))
            sure = all(line_sure for _, line_sure, _ in fixed.values())
            offered += await kinds.offer(
                s, kind="uncensor", subject_type="track", subject_id=tid, was=states_by_track[tid],
                to={"replace": {str(i): words for i, (words, _, _) in sorted(fixed.items())}},
                show=track_show(
                    t, albums, title=t.title,
                    pairs=[{"was": lines[i], "to": rep, "source": "ИИ"} for i, (_, _, rep) in sorted(fixed.items())],
                    coverage={"fixed": len(fixed), "total": max(total_masked, len(fixed))},
                    evidence=[{"line": i, "sources": [{"source": "ai", "variant_id": None}], "conflict": False}
                              for i in sorted(fixed)],
                ),
                by="ai", sure=sure, why="Восстановил ИИ по маске",
            )
            touched_areas.add("lyrics")
    return offered, touched_areas


async def flush_task(
    s: AsyncSession,
    budget: ai.Budget,
    task: str,
    *,
    force: bool = False,
    max_batch: int = ai.BATCH,
) -> tuple[int, set[str]]:
    """Drain one task from `tidy_ai_queue` if batch size or max age threshold is met (or `force=True`)."""
    stats = (await s.execute(
        select(func.count(TidyAiQueue.asked_key), func.min(TidyAiQueue.created_at))
        .where(TidyAiQueue.task == task)
    )).one()
    cnt, oldest = int(stats[0] or 0), stats[1]
    if cnt == 0:
        return 0, set()
    if not force and cnt < ai_queue.FLUSH_MIN_BATCH:
        if oldest is None or (utcnow() - oldest) < timedelta(seconds=ai_queue.FLUSH_MAX_AGE_S):
            return 0, set()
    rows = list(await s.scalars(
        select(TidyAiQueue)
        .where(TidyAiQueue.task == task)
        .order_by(TidyAiQueue.created_at.asc())
        .limit(max_batch)
    ))
    if not rows:
        return 0, set()
    questions = [{"id": idx, **row.question_json} for idx, row in enumerate(rows)]
    answers = await ai.ask(s, budget, task, questions)
    remaining_unasked = {ai.asked_key(task, q) for q in await ai.unasked(s, task, questions)}
    done_keys = [row.asked_key for row in rows if row.asked_key not in remaining_unasked]
    offered, touched = await _apply_answers(s, task, rows, answers)
    if done_keys:
        await s.execute(delete(TidyAiQueue).where(TidyAiQueue.asked_key.in_(done_keys)))
        await s.flush()
    return offered, touched


async def flush_all(*, force: bool = False, run_id: int | None = None) -> int:
    """Drain all ready tasks from `tidy_ai_queue` and apply autopilot where trusted."""
    if not ai.available() or host_guard.paused():
        return 0
    async with session_scope() as s:
        now = utcnow()
        rows = (await s.execute(
            select(TidyAiQueue.task, func.count(TidyAiQueue.asked_key), func.min(TidyAiQueue.created_at))
            .group_by(TidyAiQueue.task)
        )).all()
    tasks = [
        task
        for task, cnt, oldest in rows
        if cnt > 0 and (
            force
            or cnt >= ai_queue.FLUSH_MIN_BATCH
            or (oldest is not None and (now - oldest) >= timedelta(seconds=ai_queue.FLUSH_MAX_AGE_S))
        )
    ]
    if not tasks:
        return 0
    total_offered = 0
    touched_areas: set[str] = set()
    async with gpu_arbiter.prefer_ollama():
        for task in tasks:
            while True:
                host_guard.check()
                async with session_scope() as s:
                    budget = await ai.Budget.of_month(s)
                    if not budget.left:
                        break
                    before_cnt = int(await s.scalar(
                        select(func.count(TidyAiQueue.asked_key)).where(TidyAiQueue.task == task)
                    ) or 0)
                    n, areas_hit = await flush_task(s, budget, task, force=force)
                    total_offered += n
                    touched_areas |= areas_hit
                    after_cnt = int(await s.scalar(
                        select(func.count(TidyAiQueue.asked_key)).where(TidyAiQueue.task == task)
                    ) or 0)
                    if not force or after_cnt == 0 or after_cnt >= before_cnt:
                        break
    if total_offered and touched_areas:
        await autopilot.apply(run_id, areas=touched_areas)
        bus.broadcast("tidy", {"kind": "checked"})
    return total_offered


async def loop() -> None:
    """Background loop flushing micro-batched Tidy AI questions once full or aged."""
    await asyncio.sleep(45)
    while True:
        try:
            if not host_guard.paused():
                await flush_all(force=False)
        except host_guard.HostPaused:
            pass
        except (OSError, RuntimeError, ValueError, SQLAlchemyError):
            log.exception("tidy ai_flush loop failed")
        await asyncio.sleep(60)
