"""Provenance passport and step-by-step processing history for a track's lyrics (`GET /api/lyrics/passport`)."""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime
from typing import Literal

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import accounts
from app.library.files import main_of
from app.lyrics import archive, clean, judge, translate, translations, uncensor
from app.lyrics.providers import ORDER, TITLES
from app.models.library import LibraryEvent, Track, TrackAudioAnalysis
from app.models.lyrics import (
    Lyrics,
    LyricsKind,
    LyricsSourceRead,
    LyricsTranslation,
    LyricsVariant,
    LyricText,
    LyricTiming,
)

StepTone = Literal["clean", "changed", "warn", "muted"]


@dataclass(frozen=True)
class SourceRef:
    id: str
    title: str


@dataclass(frozen=True)
class LineDiff:
    before: str
    after: str


@dataclass(frozen=True)
class PassportStep:
    key: str
    title: str
    detail: str
    tone: StepTone = "clean"
    sources: list[SourceRef] = field(default_factory=list)
    removed_lines: list[str] = field(default_factory=list)
    diffs: list[LineDiff] = field(default_factory=list)


@dataclass(frozen=True)
class PassportEvent:
    id: int
    at: datetime
    actor: str
    reason: str


@dataclass(frozen=True)
class LyricsPassport:
    track_id: int
    kind: LyricsKind
    is_manual: bool
    source: str | None
    source_title: str
    text_sources: list[SourceRef]
    checked_sources_count: int
    rejected_clusters_count: int
    timing_source: str | None
    timing_source_title: str | None
    timing_layers_count: int
    vocal_match: float | None
    drift_iqr_ms: int | None
    offset_ms: int
    has_duet_bg: bool
    line_count: int
    steps: list[PassportStep]
    events: list[PassportEvent]


def source_title_of(source: str | None) -> str:
    if source == archive.HUB_SOURCE:
        return "Исправлено Хабом"
    if source == archive.MANUAL_SOURCE:
        return "Добавлено вручную"
    if source == "whisper":
        return "Распознано по аудио"
    if source in ("aligned", "mms_fa"):
        return "ИИ MMS_FA · по вокалу"
    if source == "instrumental":
        return "Инструментал"
    return TITLES.get(source or "", "Сохранённый текст")


def _plural_ru(n: int, one: str, few: str, many: str) -> str:
    mod100 = abs(n) % 100
    mod10 = mod100 % 10
    if 11 <= mod100 <= 19:
        return many
    if mod10 == 1:
        return one
    if 2 <= mod10 <= 4:
        return few
    return many


def _order_sources(raw_sources: list[str], primary: str | None) -> list[SourceRef]:
    valid = [src for src in dict.fromkeys(raw_sources) if src in TITLES]
    valid.sort(key=lambda src: (0 if src == primary else 1, ORDER.index(src) if src in ORDER else 999))
    return [SourceRef(id=src, title=TITLES[src]) for src in valid]


async def text_sources_of(s: AsyncSession, row: Lyrics | None) -> list[SourceRef]:
    """External catalog/lyrics providers that confirmed the active `Lyrics` row's words."""
    if row is None or row.kind == "none":
        return []
    if row.text_id is not None:
        lt = await s.get(LyricText, row.text_id)
        if lt is not None and lt.sources:
            ordered = _order_sources(list(lt.sources), row.source)
            if ordered:
                return ordered
    if row.source in TITLES:
        return [SourceRef(id=row.source, title=TITLES[row.source])]
    return []


def _collect_uncensor_diffs(
    variants: list[LyricsVariant],
    final_lines: list[str],
    preferred_source: str | None,
) -> tuple[int, list[LineDiff], list[str]]:
    """Compare raw masked variants against the uncensored active lines to surface real restored line pairs."""
    if not final_lines:
        return 0, [], []
    clean_donor_sources: list[str] = []
    masked_variants: list[tuple[LyricsVariant, list[str]]] = []
    for v in variants:
        if v.kind == "none" or v.source in ("instrumental", "whisper", "aligned"):
            continue
        cleaned = clean.clean_lyrics_payload(v.lines_json if isinstance(v.lines_json, list) else None, v.plain)
        if not cleaned.lines_text:
            continue
        if uncensor.has_censor_masks(cleaned.lines_text):
            if uncensor.cluster_similarity(cleaned.lines_text, final_lines) >= 88.0:
                masked_variants.append((v, cleaned.lines_text))
        elif v.source in TITLES and v.source not in clean_donor_sources:
            if uncensor.cluster_similarity(cleaned.lines_text, final_lines) >= 88.0:
                clean_donor_sources.append(v.source)

    if not masked_variants:
        return 0, [], clean_donor_sources

    masked_variants.sort(key=lambda pair: (0 if pair[0].source == preferred_source else 1, pair[0].id))
    best_raw_lines = masked_variants[0][1]
    regrafted = uncensor.uncensor_text_lines(best_raw_lines, final_lines)
    diffs: list[LineDiff] = []
    restored = 0
    for before_ln, after_ln in zip(best_raw_lines, regrafted, strict=False):
        if before_ln != after_ln and uncensor.has_censor_masks([before_ln]) and not uncensor.has_censor_masks([after_ln]):
            restored += 1
            if len(diffs) < 4:
                diffs.append(LineDiff(before=before_ln, after=after_ln))
    return restored, diffs, clean_donor_sources


async def build_passport(s: AsyncSession, track: Track, *, lang: str = "ru") -> LyricsPassport:
    """Assemble the complete factual processing timeline for `track.id`."""
    row = await s.get(Lyrics, track.id)
    main_file = await main_of(s, track.id)
    file_uid = main_file.uid if main_file else None
    if row is not None and row.kind != "none" and row.text_id is None:
        await judge.sync_track_layers(s, track.id, file_uid=file_uid)
        if not row.pinned:
            sel = await judge.judge_track(s, track.id, file_uid=file_uid)
            if sel.text is not None:
                row.text_id = sel.text.id
                row.timing_id = sel.timing.id if sel.timing else None

    all_texts = list((await s.scalars(select(LyricText).where(LyricText.track_id == track.id))).all())
    all_timings = list((await s.scalars(select(LyricTiming).where(LyricTiming.track_id == track.id))).all())
    variants = list((await s.scalars(
        select(LyricsVariant).where(LyricsVariant.track_id == track.id).order_by(LyricsVariant.id.asc())
    )).all())
    reads = list((await s.scalars(select(LyricsSourceRead).where(LyricsSourceRead.track_id == track.id))).all())
    analysis = (
        await s.get(TrackAudioAnalysis, file_uid)
        if file_uid
        else await s.scalar(
            select(TrackAudioAnalysis)
            .where(TrackAudioAnalysis.track_id == track.id)
            .order_by(TrackAudioAnalysis.checked_at.desc())
            .limit(1)
        )
    )

    active_lt = next((t for t in all_texts if row and t.id == row.text_id), None)
    if active_lt is None and all_texts:
        active_lt = max(all_texts, key=lambda t: (t.is_manual, len(t.sources or []), t.vocal_match or 0.0))
    active_tm = next((tm for tm in all_timings if row and tm.id == row.timing_id), None)

    final_lines = translations.source_lines(row)
    line_count = len(final_lines)
    is_manual = bool((row and (row.source == archive.MANUAL_SOURCE or row.text_pinned)) or (active_lt and active_lt.is_manual))
    text_sources = await text_sources_of(s, row)
    checked_set = {r.source for r in reads if r.source in TITLES} | {v.source for v in variants if v.source in TITLES}
    checked_count = max(len(checked_set), len(text_sources))
    rejected_clusters = max(0, len(all_texts) - (1 if active_lt else 0))

    timing_src = active_tm.source if active_tm else (row.source if row and row.kind in ("word", "synced") else None)
    timing_title = source_title_of(timing_src) if timing_src else None
    vocal_match_val = (
        active_lt.vocal_match
        if (active_lt and active_lt.vocal_match is not None)
        else (analysis.lyrics_match_ratio if analysis else None)
    )
    drift_iqr = active_tm.drift_iqr_ms if active_tm else None
    offset_ms = row.offset_ms if row else 0
    has_duet_bg = bool(
        (active_tm and active_tm.has_duet_bg)
        or (row and isinstance(row.lines_json, list) and any(
            isinstance(ln, dict) and bool(ln.get("opposite") or ln.get("bg")) for ln in row.lines_json
        ))
    )

    steps: list[PassportStep] = []
    kind: LyricsKind = row.kind if row else "none"
    if row is None or kind == "none":
        steps.append(PassportStep(
            key="sources",
            title="Текст пока отсутствует",
            detail=(
                "Композиция отмечена как инструментальная (без слов)."
                if (row and row.source == "instrumental")
                else f"Опрошено сервисов: {checked_count} — совпадений пока не найдено."
            ),
            tone="muted",
        ))
    else:
        # Step 1: Sources & Consensus
        if is_manual:
            steps.append(PassportStep(
                key="sources",
                title=f"Текст добавлен вручную · {line_count} {_plural_ru(line_count, 'строка', 'строки', 'строк')}",
                detail="Ручной текст закреплён как эталон слов и не перезаписывается фоновым поиском.",
                tone="changed",
            ))
        elif row.source == "whisper" and not text_sources:
            steps.append(PassportStep(
                key="sources",
                title=f"Распознано по вокалу в аудио · {line_count} {_plural_ru(line_count, 'строка', 'строки', 'строк')}",
                detail=f"Внешние базы ({checked_count}) не дали текста — слова расшифрованы нейросетью Whisper по выделенному голосу.",
                tone="changed",
            ))
        elif len(text_sources) >= 2:
            rej_note = (
                f", ещё {rejected_clusters} {_plural_ru(rejected_clusters, 'расходящийся вариант отсеян', 'расходящихся варианта отсеяны', 'расходящихся вариантов отсеяно')}"
                if rejected_clusters > 0
                else ""
            )
            steps.append(PassportStep(
                key="sources",
                title=f"Консенсус {len(text_sources)} {_plural_ru(len(text_sources), 'источника', 'источников', 'источников')} из {checked_count}",
                detail=f"Слова совпали ({line_count} {_plural_ru(line_count, 'строка', 'строки', 'строк')}){rej_note}.",
                tone="clean",
                sources=text_sources,
            ))
        else:
            only_title = text_sources[0].title if text_sources else source_title_of(row.source)
            steps.append(PassportStep(
                key="sources",
                title=f"Источник текста: {only_title}",
                detail=f"Проверено сервисов: {max(1, checked_count)} · получено {line_count} {_plural_ru(line_count, 'строка', 'строки', 'строк')}.",
                tone="clean",
                sources=text_sources,
            ))

        # Step 2: Ad, Watermark & Section Header Cleaning
        stripped: list[str] = list(active_lt.stripped_ads or []) if active_lt else []
        if not stripped:
            for v in variants:
                if v.kind == "none" or v.source in ("instrumental", "whisper", "aligned"):
                    continue
                cl = clean.clean_lyrics_payload(v.lines_json if isinstance(v.lines_json, list) else None, v.plain)
                prior = (
                    [x for x in raw_p if isinstance(x, str) and x]
                    if isinstance(v.details, dict) and isinstance((raw_p := v.details.get("stripped_ads")), list)
                    else []
                )
                cand_ads = [*prior, *cl.stripped_ads]
                if cand_ads and uncensor.cluster_similarity(cl.lines_text, final_lines) >= 88.0:
                    for ad in cand_ads:
                        if ad not in stripped:
                            stripped.append(ad)
        if stripped:
            n_ads = len(stripped)
            steps.append(PassportStep(
                key="clean",
                title=f"Вырезано рекламы и служебных шапок: {n_ads}",
                detail="Удалены ссылки, титры авторов и разметка разделов, которые не поются в песне.",
                tone="changed",
                removed_lines=stripped[:8],
            ))
        else:
            steps.append(PassportStep(
                key="clean",
                title="Рекламы и водяных знаков нет",
                detail="Текст прошёл фильтр краевых вставок, ссылок и служебных заголовков без мусора.",
                tone="clean",
            ))

        # Step 3: Uncensoring (`***` -> clean words onto syllable karaoke)
        restored_n, diffs, donors = _collect_uncensor_diffs(variants, final_lines, timing_src or row.source)
        still_masked = uncensor.has_censor_masks(final_lines)
        if restored_n > 0:
            donor_Refs = _order_sources(donors, None)
            donor_names = ", ".join(r.title for r in donor_Refs[:2]) if donor_Refs else "чистого источника"
            steps.append(PassportStep(
                key="uncensor",
                title=f"Снята цензура в {restored_n} {_plural_ru(restored_n, 'строке', 'строках', 'строках')}",
                detail=f"Звёздочки раскрыты по полному тексту ({donor_names}) с сохранением таймингов караоке.",
                tone="changed",
                sources=donor_Refs[:3],
                diffs=diffs,
            ))
        elif still_masked:
            steps.append(PassportStep(
                key="uncensor",
                title="В тексте остались звёздочки цензуры",
                detail="Ни один из опрошенных источников пока не отдал открытую версию — можно поправить на вкладке «Правка».",
                tone="warn",
            ))
        else:
            steps.append(PassportStep(
                key="uncensor",
                title="Цензурных масок нет",
                detail="Все слова песни открыты без пропусков и звёздочек.",
                tone="clean",
            ))

        # Step 4: Vocal Ground-Truth & Karaoke Timing Layer
        kind_ru = {"word": "пословное караоке", "synced": "построчный тайминг", "plain": "без таймингов"}.get(kind, kind)
        n_layers = max(len(all_timings), 1 if kind in ("word", "synced") else 0)
        parts: list[str] = []
        if vocal_match_val is not None:
            parts.append(f"совпадение с вокалом {round(vocal_match_val * 100)}%")
        if drift_iqr is not None:
            parts.append(f"разброс ±{drift_iqr} мс")
        if offset_ms:
            sign = "+" if offset_ms > 0 else "−"
            parts.append(f"автосдвиг {sign}{abs(offset_ms)} мс")
        if has_duet_bg:
            parts.append("дуэты и бэк-вокал")

        if kind in ("word", "synced"):
            layers_note = f"Из {n_layers} слоёв синхронизации выбран " if n_layers > 1 else "Активен слой "
            detail_tail = f" ({' · '.join(parts)})" if parts else ""
            steps.append(PassportStep(
                key="timing",
                title=f"Караоке: {timing_title or source_title_of(row.source)} · {kind_ru}",
                detail=f"{layers_note}{timing_title or source_title_of(row.source)}{detail_tail}.",
                tone="clean",
            ))
        else:
            steps.append(PassportStep(
                key="timing",
                title="Ожидает пословной синхронизации по аудио",
                detail="Таймингов у внешних сервисов нет — видеокарта построит пословное караоке MMS_FA в фоне.",
                tone="muted",
            ))

        # Step 5: AI Translation & Manual Line Refinements
        detected = translate.detect("\n".join(final_lines)) if final_lines else None
        sig = translations.sig_of(final_lines) if final_lines else ""
        tr_row = await s.get(LyricsTranslation, (track.id, lang, sig)) if sig else None
        lang_title = translate.LANGS.get(lang, (lang.upper(),))[0]
        if tr_row is not None and tr_row.lines_json:
            edited_list = [x for x in (tr_row.edited_json or []) if isinstance(x, int)]
            model_name = tr_row.model or translate.TITLES.get(tr_row.provider or "", "ИИ Хаба")
            edit_note = (
                f" · вручную уточнено {len(edited_list)} {_plural_ru(len(edited_list), 'строка', 'строки', 'строк')}"
                if edited_list
                else ""
            )
            steps.append(PassportStep(
                key="translation",
                title=f"Перевод на {lang_title.lower()} готов",
                detail=f"Модель {model_name}{edit_note}.",
                tone="changed" if edited_list else "clean",
            ))
        elif detected == lang:
            steps.append(PassportStep(
                key="translation",
                title="Песня уже на языке слушателя",
                detail=f"Определён язык оригинала ({lang_title}) — автоматический перевод не требуется.",
                tone="muted",
            ))
        else:
            steps.append(PassportStep(
                key="translation",
                title=f"Перевод на {lang_title.lower()}",
                detail="Перевод создаётся ИИ Хаба при первом включении или в фоновой очереди.",
                tone="muted",
            ))

    # Recent audit journal events (`library_events` category == "lyrics")
    ev_rows = list((await s.scalars(
        select(LibraryEvent)
        .where(
            LibraryEvent.entity_type == "track",
            LibraryEvent.entity_id == track.id,
            LibraryEvent.category == "lyrics",
        )
        .order_by(LibraryEvent.at.desc(), LibraryEvent.id.desc())
        .limit(5)
    )).all())
    user_ids = {e.actor_user_id for e in ev_rows if e.actor_user_id is not None}
    usernames = await accounts.usernames(s, user_ids) if user_ids else {}
    events = [
        PassportEvent(
            id=e.id,
            at=e.at,
            actor=(usernames.get(e.actor_user_id) if e.actor_user_id else None) or e.actor_label or "Хаб",
            reason=e.reason or _fallback_event_reason(e),
        )
        for e in ev_rows
    ]

    return LyricsPassport(
        track_id=track.id,
        kind=kind,
        is_manual=is_manual,
        source=row.source if row else None,
        source_title=source_title_of(row.source if row else None),
        text_sources=text_sources,
        checked_sources_count=checked_count,
        rejected_clusters_count=rejected_clusters,
        timing_source=timing_src,
        timing_source_title=timing_title,
        timing_layers_count=len(all_timings),
        vocal_match=vocal_match_val,
        drift_iqr_ms=drift_iqr,
        offset_ms=offset_ms,
        has_duet_bg=has_duet_bg,
        line_count=line_count,
        steps=steps,
        events=events,
    )


def _fallback_event_reason(ev: LibraryEvent) -> str:
    meta = ev.meta_json if isinstance(ev.meta_json, dict) else {}
    if ev.kind == "lyrics.offset":
        diff = ev.diff_json if isinstance(ev.diff_json, dict) else {}
        pair = diff.get("offset_ms")
        if isinstance(pair, list) and len(pair) == 2 and isinstance(pair[1], (int, float)):
            val = int(pair[1])
            sign = "+" if val > 0 else "−" if val < 0 else ""
            return f"Сдвиг тайминга: {sign}{abs(val)} мс"
        return "Изменён сдвиг тайминга"
    src = source_title_of(str(meta["source"])) if meta.get("source") else "обновление"
    knd = {"word": "по словам", "synced": "по строкам", "plain": "без таймингов", "none": "скрыт"}.get(
        str(meta.get("kind") or ""), ""
    )
    return f"Обновлён текст ({src}{f' · {knd}' if knd else ''})"
