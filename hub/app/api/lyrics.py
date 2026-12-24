"""Lyrics of a library track (app/lyrics): for the player, the user's own choices and the admin's sources."""

from __future__ import annotations

from datetime import datetime
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import Field
from sqlalchemy.ext.asyncio import AsyncSession

from app import audit, vocal
from app.ai import llm
from app.auth import admin_user, current_user, require_perm
from app.config import get_settings
from app.db import get_session, session_scope
from app.jobs import vocal_align
from app.jobs.queue import notify
from app.library.files import main_of
from app.lyrics import (
    archive,
    bg_translate,
    passport,
    reading,
    service,
    similarity,
    sources_extra,
    translate,
    translations,
)
from app.lyrics.providers import TITLES
from app.lyrics.reading import Reading
from app.mixes import embedder
from app.models.accounts import User
from app.models.library import Track
from app.models.lyrics import Lyrics, LyricsKind, LyricsVariant
from app.schema import Schema

router = APIRouter(prefix="/api/lyrics", tags=["lyrics"])


class LyricsWord(Schema):
    t: int  # ms from the start of the track
    text: str
    end: int | None = None
    part: bool = False  # True when this syllable continues directly into the next without a space


class LyricsBg(Schema):
    """Timed background/harmony vocal line attached to a lead line."""

    t: int
    text: str
    end: int | None = None
    words: list[LyricsWord] | None = None


class LyricsLine(Schema):
    t: int
    text: str
    end: int | None = None
    words: list[LyricsWord] | None = None  # only where the source times the parts of the line
    opposite: bool = False  # True for the duet partner (right-aligned, Spicy Lyrics / Apple Music style)
    bg: list[LyricsBg] | None = None  # timed background vocals belonging to this line


class SourceOut(Schema):
    id: str
    title: str


class LyricsOut(Schema):
    track_id: int | None = None  # None: the track is not in the Hub's library (no lyrics for it)
    variant_id: int | None = None
    kind: LyricsKind = "none"
    source: str | None = None
    source_title: str | None = None
    text_sources: list[SourceOut] = []
    lines: list[LyricsLine] | None = None
    plain: str | None = None
    offset_ms: int = 0
    pinned: bool = False
    text_pinned: bool = False
    auto_v2: bool = False
    reading: Reading | None = None  # how the text is read, for a Japanese, Chinese or Korean one


class _LyricsText(Schema):
    source: str
    source_title: str
    kind: LyricsKind
    preview: str


class CandidateOut(_LyricsText):
    variant_id: int | None = None  # a saved variant it is


class VariantOut(_LyricsText):
    variant_id: int
    date: str
    parent_id: int | None = None
    coverage: dict[str, int] | None = None


class LyricsHitOut(Schema):
    track_id: int
    nd_song_id: str | None = None
    ref: str | None = None
    line: str = ""  # the line the words were found in


class OffsetIn(Schema):
    track_id: int
    offset_ms: int = Field(ge=-15_000, le=15_000)


class ChooseIn(Schema):
    track_id: int
    source: str | None = None  # None: this track has no lyrics (an instrumental, a wrong text)
    variant_id: int | None = None


class ManualLyricsIn(Schema):
    track_id: int
    text: str = Field(min_length=1, max_length=100_000)


class SourceIn(Schema):
    id: str
    on: bool = True


class SettingsIn(Schema):
    sources: list[SourceIn]
    retry_days: int = 7
    on_add: bool = True
    auto_v2: bool | None = None


class SourceSwitchOut(Schema):
    """A source of lyrics or a translator, and whether it is asked."""

    id: str
    title: str
    on: bool
    unavailable: str | None = None


class LangOut(Schema):
    code: str
    title: str


class SettingsOut(Schema):
    sources: list[SourceSwitchOut]  # in the order they are asked
    retry_days: int
    on_add: bool
    auto_v2: bool = False
    stats: dict[str, int]


async def _out(s: AsyncSession, row: Lyrics, *, auto_v2: bool = False) -> LyricsOut:
    text = translations.source_lines(row)
    srcs = await passport.text_sources_of(s, row)
    return LyricsOut(
        track_id=row.track_id, variant_id=row.variant_id, kind=row.kind, source=row.source,
        source_title=_source_title(row.source) if row.source else None,
        text_sources=[SourceOut(id=x.id, title=x.title) for x in srcs],
        lines=row.lines_json, plain=row.plain, offset_ms=row.offset_ms,
        pinned=row.pinned, text_pinned=bool(row.text_pinned), auto_v2=auto_v2,
        reading=reading.of(text, translate.detect("\n".join(text))) if text else None,
    )


async def _own(s: AsyncSession, track_id: int) -> Track:
    track = await s.get(Track, track_id)
    if track is None:
        raise HTTPException(404, "Трек не найден в библиотеке")
    return track


@router.get("", response_model=LyricsOut)
async def get(nd_song_id: str | None = None, ref: str | None = None, user: User = Depends(current_user),
              s: AsyncSession = Depends(get_session, scope="function")):
    """The lyrics of a track the page names: from the Hub's database, or found now (seconds) and kept. The track
    need not be downloaded: a song of the catalog has its text too."""
    track = await service.track_for(s, nd_song_id=nd_song_id, ref=ref, user_id=user.id)
    if track is None:
        return LyricsOut()
    row = await service.ensure(s, track)
    auto_v2 = bool((await service.get_settings_row(s)).get("auto_v2"))
    out = await _out(s, row, auto_v2=auto_v2)
    await s.commit()
    return out


@router.get("/search", response_model=list[LyricsHitOut])
async def search(q: str, user: User = Depends(current_user), s: AsyncSession = Depends(get_session, scope="function")):
    """The library's tracks whose lyrics have `q` in them (the search of a playlist looks inside the texts too)."""
    return await service.search(s, q)


@router.get("/candidates", response_model=list[CandidateOut])
async def candidates(track_id: int, user: User = Depends(current_user),
                     s: AsyncSession = Depends(get_session, scope="function")):
    found = await service.candidates(s, await _own(s, track_id))
    def preview(f) -> str:
        texts = [x["text"] for x in f.lines] if f.lines else (f.plain or "").splitlines()
        return "\n".join(texts[:4])

    return [CandidateOut(source=f.source, source_title=_source_title(f.source), kind=f.kind,
                         preview=preview(f), variant_id=f.variant_id) for f in found]


def _source_title(source: str | None) -> str:
    if source == archive.HUB_SOURCE:
        return "Исправлено Хабом"
    if source == archive.MANUAL_SOURCE:
        return "Добавлено вручную"
    if source == "whisper":
        return "Распознано по аудио"
    if source == "aligned":
        return "Синхронизировано по аудио"
    return TITLES.get(source or "", "Сохранённый текст")


@router.get("/variants", response_model=list[VariantOut])
async def variants(track_id: int, user: User = Depends(current_user),
                   s: AsyncSession = Depends(get_session, scope="function")):
    await _own(s, track_id)
    rows = await service.variants(s, track_id)
    return [VariantOut(variant_id=v.id, source=v.source, source_title=_source_title(v.source), kind=v.kind,
                       preview=_preview_variant(v), date=v.created_at.date().isoformat(), parent_id=v.parent_id,
                       coverage=(v.details or {}).get("coverage")) for v in rows]


class ProbeOut(Schema):
    source: str
    source_title: str
    status: Literal["found", "none", "timeout", "error"]
    seconds: float
    kind: LyricsKind | None = None
    preview: str | None = None
    variant_id: int | None = None
    cached: bool = False


def _preview_variant(variant: LyricsVariant) -> str:
    texts = [x["text"] for x in variant.lines_json] if variant.lines_json else (variant.plain or "").splitlines()
    return "\n".join(texts[:4])


@router.get("/sources", response_model=list[SourceOut])
async def sources(user: User = Depends(current_user), s: AsyncSession = Depends(get_session, scope="function")):
    """The sources that are on, in the admin's order: «Другой вариант» asks each of them itself."""
    return [SourceOut(id=x, title=TITLES[x]) for x in service.enabled(await service.get_settings_row(s))]


@router.get("/probe", response_model=ProbeOut)
async def probe(track_id: int, source: str, refresh: bool = False, user: User = Depends(current_user),
                s: AsyncSession = Depends(get_session, scope="function")):
    """What one source has for the track, and how long it took to say (it is not waited for longer than
    `PROBE_WAIT_S`): the page asks the sources side by side and shows each as it answers."""
    if source not in TITLES:
        raise HTTPException(400, "Неизвестный источник")
    track = await _own(s, track_id)
    read = await service.read_source(s, track, await service.query_of(s, track), source, refresh=refresh)
    return ProbeOut(source=source, source_title=TITLES[source], seconds=read.seconds, cached=read.cached,
                    status="found" if read.variant else "none" if read.status == "instrumental" else read.status,
                    kind=read.variant.kind if read.variant else None,
                    preview=_preview_variant(read.variant) if read.variant else None,
                    variant_id=read.variant.id if read.variant else None)


@router.post("/choose", response_model=LyricsOut)
async def choose(body: ChooseIn, user: User = Depends(require_perm("edit_lyrics")),
                 s: AsyncSession = Depends(get_session, scope="function")):
    if body.source is not None and body.source not in TITLES:
        raise HTTPException(400, "Неизвестный источник")
    if body.source is not None and body.variant_id is not None:
        raise HTTPException(422, "Выберите один вариант текста")
    try:
        with audit.as_actor("user", user_id=user.id):
            row = await service.choose(s, await _own(s, body.track_id), body.source, variant_id=body.variant_id)
    except LookupError as e:
        raise HTTPException(404, str(e)) from e
    auto_v2 = bool((await service.get_settings_row(s)).get("auto_v2"))
    out = await _out(s, row, auto_v2=auto_v2)
    await s.commit()
    return out


@router.post("/manual", response_model=LyricsOut)
async def save_manual(body: ManualLyricsIn, user: User = Depends(require_perm("edit_lyrics")),
                      s: AsyncSession = Depends(get_session, scope="function")):
    """Save user-supplied lyrics (plain text or LRC) and wake background GPU karaoke alignment & translation."""
    track = await _own(s, body.track_id)
    try:
        with audit.as_actor("user", user_id=user.id):
            row = await service.save_manual(s, track, body.text, user_id=user.id)
    except ValueError as e:
        raise HTTPException(422, str(e)) from e
    auto_v2 = bool((await service.get_settings_row(s)).get("auto_v2"))
    await vocal_align.enqueue_realign(s, track.id)
    out = await _out(s, row, auto_v2=auto_v2)
    await s.commit()
    vocal.request_wake()
    bg_translate.request_wake()
    return out


class ResetIn(Schema):
    track_id: int


@router.post("/reset", response_model=LyricsOut)
async def reset(body: ResetIn, user: User = Depends(require_perm("edit_lyrics")),
                s: AsyncSession = Depends(get_session, scope="function")):
    """Forget manual overrides or stale AI timing layers, re-probe sources, and queue fresh GPU vocal alignment."""
    track = await _own(s, body.track_id)
    with audit.as_actor("user", user_id=user.id):
        row = await service.ensure(s, track, force=True)
    auto_v2 = bool((await service.get_settings_row(s)).get("auto_v2"))
    if row.kind != "none":
        await vocal_align.enqueue_realign(s, track.id)
    out = await _out(s, row, auto_v2=auto_v2)
    await s.commit()
    vocal.request_wake()
    bg_translate.request_wake()
    return out


@router.post("/offset", response_model=LyricsOut)
async def offset(body: OffsetIn, user: User = Depends(require_perm("edit_lyrics")),
                 s: AsyncSession = Depends(get_session, scope="function")):
    """The text runs early or late against this file: shift it (kept with the text, for everyone)."""
    row = await s.get(Lyrics, body.track_id)
    if row is None:
        raise HTTPException(404, "У этого трека нет текста")
    prev = row.offset_ms
    row.offset_ms = body.offset_ms
    if prev != body.offset_ms:
        with audit.as_actor("user", user_id=user.id):
            audit.record(
                s,
                "track",
                body.track_id,
                category="lyrics",
                kind="lyrics.offset",
                diff={"offset_ms": [prev, body.offset_ms]},
            )
    auto_v2 = bool((await service.get_settings_row(s)).get("auto_v2"))
    out = await _out(s, row, auto_v2=auto_v2)
    await s.commit()
    return out


class PassportDiffOut(Schema):
    before: str
    after: str


class PassportStepOut(Schema):
    key: str
    title: str
    detail: str
    tone: passport.StepTone = "clean"
    sources: list[SourceOut] = []
    removed_lines: list[str] = []
    diffs: list[PassportDiffOut] = []


class PassportEventOut(Schema):
    id: int
    at: datetime
    actor: str
    reason: str


class LyricsPassportOut(Schema):
    track_id: int
    kind: LyricsKind = "none"
    is_manual: bool = False
    source: str | None = None
    source_title: str = "—"
    text_sources: list[SourceOut] = []
    checked_sources_count: int = 0
    rejected_clusters_count: int = 0
    timing_source: str | None = None
    timing_source_title: str | None = None
    timing_layers_count: int = 0
    vocal_match: float | None = None
    drift_iqr_ms: int | None = None
    offset_ms: int = 0
    has_duet_bg: bool = False
    line_count: int = 0
    steps: list[PassportStepOut] = []
    events: list[PassportEventOut] = []


@router.get("/passport", response_model=LyricsPassportOut)
async def get_passport(
    track_id: int,
    lang: str = "ru",
    user: User = Depends(current_user),
    s: AsyncSession = Depends(get_session, scope="function"),
) -> LyricsPassportOut:
    """Provenance summary and factual 5-stage processing timeline for a track's active lyrics."""
    track = await _own(s, track_id)
    safe_lang = lang if lang in translate.LANGS else "ru"
    p = await passport.build_passport(s, track, lang=safe_lang)
    await s.commit()
    return LyricsPassportOut(
        track_id=p.track_id,
        kind=p.kind,
        is_manual=p.is_manual,
        source=p.source,
        source_title=p.source_title,
        text_sources=[SourceOut(id=x.id, title=x.title) for x in p.text_sources],
        checked_sources_count=p.checked_sources_count,
        rejected_clusters_count=p.rejected_clusters_count,
        timing_source=p.timing_source,
        timing_source_title=p.timing_source_title,
        timing_layers_count=p.timing_layers_count,
        vocal_match=p.vocal_match,
        drift_iqr_ms=p.drift_iqr_ms,
        offset_ms=p.offset_ms,
        has_duet_bg=p.has_duet_bg,
        line_count=p.line_count,
        steps=[
            PassportStepOut(
                key=st.key,
                title=st.title,
                detail=st.detail,
                tone=st.tone,
                sources=[SourceOut(id=x.id, title=x.title) for x in st.sources],
                removed_lines=st.removed_lines,
                diffs=[PassportDiffOut(before=d.before, after=d.after) for d in st.diffs],
            )
            for st in p.steps
        ],
        events=[PassportEventOut(id=ev.id, at=ev.at, actor=ev.actor, reason=ev.reason) for ev in p.events],
    )


class TranslationOut(Schema):
    status: str  # ready / same (the song is in that language) / skipped (a language the listener reads) / none
    lang: str
    detected: str | None = None  # the language of the lyrics, where the Hub can tell
    provider: str | None = None
    provider_title: str | None = None
    model: str | None = None
    lines: list[str] = []  # line for line with the lyrics (`lines`, or the lines of `plain`)
    edited: list[int] = []  # the lines corrected by hand


class RetranslateIn(Schema):
    track_id: int
    lang: str
    provider: str | None = None  # None: the admin's order
    variant_id: int | None = None


class TranslationLineIn(Schema):
    track_id: int
    lang: str
    index: int = Field(ge=0)
    text: str = Field(max_length=1000)
    variant_id: int | None = None


class TranslatorsOut(Schema):
    providers: list[SourceSwitchOut]
    langs: list[LangOut]
    llm: bool  # the Hub's LLM is set up
    model: str = ""  # active LLM model used for lyrics translation
    is_local: bool = False  # True when using local Ollama / GPU


class BgTranslateIn(Schema):
    enabled: bool


class BgTranslateStatusOut(Schema):
    configured: bool
    enabled: bool
    is_local: bool
    model: str = ""
    target: str = "ru"
    state: bg_translate.LiveState = "off"
    note: str | None = None
    current_artist: str | None = None
    current_title: str | None = None
    fresh: int = 0
    outdated: int = 0
    untranslated: int = 0
    total: int = 0
    rate_per_hour: float | None = None
    eta_minutes: int | None = None
    last_at: datetime | None = None


def _translation_out(r: translations.Result) -> TranslationOut:
    title = translate.TITLES.get(r.provider or "") or translate.LEGACY_TITLES.get(r.provider or "")
    return TranslationOut(
        status=r.status, lang=r.lang, detected=r.detected, provider=r.provider,
        provider_title=title, model=r.model, lines=r.lines, edited=r.edited,
    )


def _lang(code: str) -> str:
    if code not in translate.LANGS:
        raise HTTPException(400, "Неизвестный язык перевода")
    return code


@router.get("/translation", response_model=TranslationOut)
async def translation(track_id: int, lang: str, skip: str = "", force: bool = False, variant_id: int | None = None,
                      user: User = Depends(current_user), s: AsyncSession = Depends(get_session, scope="function")):
    """The track's lyrics in `lang`: from the database, or translated now (seconds with Google, up to minutes with a
    local model) and kept. `skip`: the languages the listener reads, comma-separated — a song in one of them is
    left alone unless `force`."""
    track = await _own(s, track_id)
    try:
        r = await translations.get(s, track, _lang(lang), skip=frozenset(x for x in skip.split(",") if x), force=force,
                                   variant_id=variant_id)
    except LookupError as e:
        raise HTTPException(404, str(e)) from e
    except translate.TranslateError as e:
        raise HTTPException(502, str(e)) from e
    return _translation_out(r)


@router.post("/translation/redo", response_model=TranslationOut)
async def retranslate(body: RetranslateIn, user: User = Depends(require_perm("edit_lyrics")),
                      s: AsyncSession = Depends(get_session, scope="function")):
    """Translate again with the Hub's LLM: the lines corrected by hand stay."""
    if body.provider is not None and body.provider not in translate.PROVIDERS:
        raise HTTPException(400, "Неизвестный переводчик")
    track = await _own(s, body.track_id)
    try:
        r = await translations.get(s, track, _lang(body.lang), force=True,
                                   provider="llm", variant_id=body.variant_id)
    except LookupError as e:
        raise HTTPException(404, str(e)) from e
    except translate.TranslateError as e:
        raise HTTPException(502, str(e)) from e
    return _translation_out(r)


@router.put("/translation/line", response_model=TranslationOut)
async def edit_translation(body: TranslationLineIn, user: User = Depends(require_perm("edit_lyrics")),
                           s: AsyncSession = Depends(get_session, scope="function")):
    """A line of the translation corrected by hand (kept for everyone, and through a new translation)."""
    try:
        r = await translations.edit(s, body.track_id, _lang(body.lang), body.index, body.text, variant_id=body.variant_id)
    except LookupError as e:
        raise HTTPException(404, str(e)) from e
    return _translation_out(r)


async def _translators_out() -> TranslatorsOut:
    cfg = get_settings()
    ok = llm.lyrics_configured(cfg)
    base_url, _, model, _ = llm.lyrics_config(cfg)
    return TranslatorsOut(
        providers=[SourceSwitchOut(id="llm", title=translate.TITLES["llm"], on=True)],
        langs=[LangOut(code=code, title=names[0]) for code, names in translate.LANGS.items()],
        llm=ok,
        model=model if ok else "",
        is_local=ok and llm.is_local(base_url),
    )


@router.get("/translators", response_model=TranslatorsOut)
async def translators(user: User = Depends(current_user)):
    return await _translators_out()


def _bg_out(st: bg_translate.BgStatus) -> BgTranslateStatusOut:
    return BgTranslateStatusOut(
        configured=st.configured,
        enabled=st.enabled,
        is_local=st.is_local,
        model=st.model,
        target=st.target,
        state=st.state,
        note=st.note,
        current_artist=st.current_artist,
        current_title=st.current_title,
        fresh=st.fresh,
        outdated=st.outdated,
        untranslated=st.untranslated,
        total=st.total,
        rate_per_hour=st.rate_per_hour,
        eta_minutes=st.eta_minutes,
        last_at=st.last_at,
    )


@router.get("/translation/bg", response_model=BgTranslateStatusOut)
async def translation_bg_status(user: User = Depends(admin_user),
                                s: AsyncSession = Depends(get_session, scope="function")):
    return _bg_out(await bg_translate.snapshot(s))


@router.put("/translation/bg", response_model=BgTranslateStatusOut)
async def translation_bg_toggle(body: BgTranslateIn, user: User = Depends(admin_user),
                                s: AsyncSession = Depends(get_session, scope="function")):
    await bg_translate.set_enabled(s, body.enabled)
    await s.commit()
    return _bg_out(await bg_translate.snapshot(s))


async def _settings_out(s: AsyncSession) -> SettingsOut:
    v = await service.get_settings_row(s)
    unavail = await sources_extra.source_unavailability()
    return SettingsOut(
        sources=[SourceSwitchOut(**x, title=TITLES[x["id"]], unavailable=unavail.get(x["id"])) for x in v["sources"]],
        retry_days=v["retry_days"],
        on_add=v["on_add"],
        auto_v2=bool(v.get("auto_v2", False)),
        stats=await service.stats(s),
    )


@router.get("/settings", response_model=SettingsOut)
async def settings(user: User = Depends(admin_user), s: AsyncSession = Depends(get_session, scope="function")):
    return await _settings_out(s)


@router.put("/settings", response_model=SettingsOut)
async def save_settings(body: SettingsIn, user: User = Depends(admin_user),
                        s: AsyncSession = Depends(get_session, scope="function")):
    await service.save_settings(s, body.model_dump())
    await s.commit()
    return await _settings_out(s)


@router.post("/scan", response_model=SettingsOut)
async def scan(user: User = Depends(admin_user), s: AsyncSession = Depends(get_session, scope="function")):
    """Look for the lyrics of every track that was not checked yet, in the background."""
    await service.enqueue_scan_once(s, forced=True)
    await s.commit()
    notify()
    return await _settings_out(s)


class SimilarLyricsOut(Schema):
    track_id: int
    artist: str
    title: str
    album: str | None = None
    jaccard: float
    containment: float
    kind: Literal["same_lyrics", "similar_lyrics"]


class FuzzyLyricHitOut(Schema):
    track_id: int
    artist: str
    title: str
    album: str | None = None
    snippet: str
    score: float


class VocalAnalysisOut(Schema):
    file_uid: str
    vocal_ratio: float | None = None
    language: str | None = None
    lyrics_match_ratio: float | None = None
    suggested_offset_ms: int | None = None
    censor_hits: int = 0


@router.get("/similar", response_model=list[SimilarLyricsOut])
async def similar_by_lyrics(track_id: int, limit: int = 10, user: User = Depends(current_user),
                            s: AsyncSession = Depends(get_session, scope="function")):
    """Library tracks sharing similar or identical lyrics (covers, remixes, alternate versions)."""
    hits = await similarity.similar_tracks(s, track_id, limit=min(max(limit, 1), 30))
    return [
        SimilarLyricsOut(
            track_id=h.track_id, artist=h.artist, title=h.title, album=h.album,
            jaccard=h.jaccard, containment=h.containment,
            kind="same_lyrics" if h.kind == "same_lyrics" else "similar_lyrics",
        )
        for h in hits
    ]


@router.get("/fuzzy", response_model=list[FuzzyLyricHitOut])
async def fuzzy_lyrics_search(q: str, limit: int = 20, user: User = Depends(current_user),
                              s: AsyncSession = Depends(get_session, scope="function")):
    """Search library lyrics by approximate memory or partial words."""
    hits = await similarity.fuzzy_search(s, q, limit=min(max(limit, 1), 50))
    return [
        FuzzyLyricHitOut(
            track_id=h.track_id, artist=h.artist, title=h.title, album=h.album,
            snippet=h.snippet, score=h.score,
        )
        for h in hits
    ]


@router.post("/analyze-vocal", response_model=VocalAnalysisOut)
async def analyze_vocal_now(track_id: int, user: User = Depends(require_perm("edit_lyrics"))):
    """Run GPU vocal analysis (Demucs + Whisper + alignment + audio censor detection) on one track right now."""
    if not embedder.configured():
        raise HTTPException(503, "Аудио-сервис (embedder) не настроен")
    async with session_scope() as s:
        track = await _own(s, track_id)
        file = await main_of(s, track.id)
        if file is None:
            raise HTTPException(400, "У трека нет аудиофайла")
        req = await vocal.prepare_vocal_request(s, track, file)
    try:
        async with embedder.EmbedderClient() as client:
            res = await client.analyze_vocal(
                req.file_path,
                lyrics_lines=req.lines,
                line_starts_ms=req.line_starts,
                language=req.lang_hint,
                watch_words=req.watch,
                expected_duration_ms=req.expected_duration_ms,
            )
    except embedder.EmbedderDown as exc:
        raise HTTPException(503, f"Аудио-сервис сейчас недоступен: {exc}") from exc
    async with session_scope() as s:
        track = await _own(s, req.track_id)
        file = await main_of(s, track.id)
        if file is None or file.uid != req.file_uid:
            raise HTTPException(409, "Аудиофайл трека изменился во время анализа")
        row = await vocal.apply_vocal_result(s, track, file, req, res)
    return VocalAnalysisOut(
        file_uid=row.file_uid,
        vocal_ratio=row.vocal_ratio,
        language=row.language,
        lyrics_match_ratio=row.lyrics_match_ratio,
        suggested_offset_ms=row.suggested_offset_ms,
        censor_hits=len(row.censor_hits_json or []),
    )
