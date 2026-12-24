"""Admin HTTP endpoints for the Shadow Lyrics & Karaoke Audition Stand (`/api/lyrics/lab`)."""

from __future__ import annotations

from datetime import datetime

from fastapi import APIRouter, Depends, HTTPException
from pydantic import Field
from sqlalchemy.ext.asyncio import AsyncSession

from app import audit, vocal
from app.api.lyrics import LyricsLine
from app.auth import admin_user
from app.db import get_session
from app.library.schemas import NdSongOut
from app.lyrics import lab
from app.models.accounts import User
from app.models.lyrics import LyricsKind
from app.schema import Schema

router = APIRouter(prefix="/api/lyrics/lab", tags=["lyrics"])


class LabStatsOut(Schema):
    total_filed: int
    word_count: int
    synced_count: int
    plain_count: int
    none_count: int
    locked_synced_count: int


class LabTimingOptionOut(Schema):
    timing_id: int
    text_id: int
    source: str
    source_title: str
    kind: LyricsKind = "synced"
    drift_iqr_ms: int | None = None
    offset_ms: int = 0
    vocal_match: float | None = None
    n_lines: int = 0
    selected: bool = False


class LyricLabItemOut(Schema):
    track_id: int
    bucket: str
    bucket_title: str
    status: str
    applied: bool = False
    card: NdSongOut
    before_kind: LyricsKind = "none"
    before_source: str | None = None
    before_source_title: str = "—"
    before_offset_ms: int = 0
    before_vocal_match: float | None = None
    before_drift_iqr_ms: int | None = None
    before_lines: list[LyricsLine] | None = None
    before_plain: str | None = None
    after_kind: LyricsKind = "none"
    after_text_sources: list[str] = []
    after_timing_id: int | None = None
    after_timing_source: str | None = None
    after_timing_title: str = "—"
    after_offset_ms: int = 0
    after_vocal_match: float | None = None
    after_drift_iqr_ms: int | None = None
    after_lines: list[LyricsLine] | None = None
    after_plain: str | None = None
    stripped_ads: list[str] = []
    timings: list[LabTimingOptionOut] = []
    preview_ms: int = 0
    summary: str = ""
    verdict: lab.LabVerdict | None = None
    updated_at: datetime


class LyricLabOverviewOut(Schema):
    auto_v2: bool
    running: bool
    current_track_id: int | None = None
    queued_count: int
    ready_count: int
    good_count: int
    bad_count: int
    keep_old_count: int = 0
    both_bad_count: int = 0
    stats: LabStatsOut
    items: list[LyricLabItemOut]


class LabRunIn(Schema):
    per_bucket: int = Field(default=10, ge=2, le=25)
    reset: bool = False


class LabAddTrackIn(Schema):
    track_id: int


class LabVerdictIn(Schema):
    track_id: int
    verdict: lab.LabVerdict | None = None


class LabPickTimingIn(Schema):
    track_id: int
    timing_id: int


class LabApplyIn(Schema):
    track_id: int


class LabApplyBatchIn(Schema):
    include_unreviewed: bool = False


class LabAutoV2In(Schema):
    enabled: bool


class LabSearchHitOut(Schema):
    track_id: int
    artist: str
    title: str
    album: str | None = None
    kind: LyricsKind = "none"
    in_lab: bool = False


def _as_kind(val: str) -> LyricsKind:
    if val in ("word", "synced", "plain", "none"):
        return val
    return "none"


def _as_verdict(val: str | None) -> lab.LabVerdict | None:
    if val in ("good", "keep_old", "both_bad", "bad"):
        return val
    return None


def _item_out(view: lab.LabRowView) -> LyricLabItemOut:
    it = view.item
    return LyricLabItemOut(
        track_id=it.track_id,
        bucket=it.bucket,
        bucket_title=lab.BUCKET_TITLES.get(it.bucket, it.bucket),
        status=it.status,
        applied=view.applied,
        card=view.card,
        before_kind=_as_kind(it.before_kind),
        before_source=it.before_source,
        before_source_title=lab.source_label(it.before_source),
        before_offset_ms=it.before_offset_ms,
        before_vocal_match=it.before_vocal_match,
        before_drift_iqr_ms=it.before_drift_iqr_ms,
        before_lines=[LyricsLine.model_validate(x) for x in it.before_lines_json] if it.before_lines_json else None,
        before_plain=it.before_plain,
        after_kind=_as_kind(it.after_kind),
        after_text_sources=list(it.after_text_sources or []),
        after_timing_id=it.after_timing_id,
        after_timing_source=it.after_timing_source,
        after_timing_title=lab.source_label(it.after_timing_source),
        after_offset_ms=it.after_offset_ms,
        after_vocal_match=it.after_vocal_match,
        after_drift_iqr_ms=it.after_drift_iqr_ms,
        after_lines=[LyricsLine.model_validate(x) for x in it.after_lines_json] if it.after_lines_json else None,
        after_plain=it.after_plain,
        stripped_ads=list(it.stripped_ads or []),
        timings=[
            LabTimingOptionOut(
                timing_id=c.timing_id,
                text_id=c.text_id,
                source=c.source,
                source_title=c.source_title,
                kind=c.kind,
                drift_iqr_ms=c.drift_iqr_ms,
                offset_ms=c.offset_ms,
                vocal_match=c.vocal_match,
                n_lines=c.n_lines,
                selected=c.selected,
            )
            for c in view.timings
        ],
        preview_ms=it.preview_ms,
        summary=it.summary,
        verdict=_as_verdict(it.verdict),
        updated_at=it.updated_at,
    )


async def _overview_out(s: AsyncSession) -> LyricLabOverviewOut:
    ov = await lab.get_overview(s)
    return LyricLabOverviewOut(
        auto_v2=ov.auto_v2,
        running=ov.running,
        current_track_id=ov.current_track_id,
        queued_count=ov.queued_count,
        ready_count=ov.ready_count,
        good_count=ov.good_count,
        bad_count=ov.bad_count,
        keep_old_count=ov.keep_old_count,
        both_bad_count=ov.both_bad_count,
        stats=LabStatsOut(
            total_filed=ov.stats.total_filed,
            word_count=ov.stats.word_count,
            synced_count=ov.stats.synced_count,
            plain_count=ov.stats.plain_count,
            none_count=ov.stats.none_count,
            locked_synced_count=ov.stats.locked_synced_count,
        ),
        items=[_item_out(v) for v in ov.items],
    )


@router.get("", response_model=LyricLabOverviewOut)
async def get_lab_overview(
    user: User = Depends(admin_user),
    s: AsyncSession = Depends(get_session, scope="function"),
) -> LyricLabOverviewOut:
    return await _overview_out(s)


@router.get("/search-tracks", response_model=list[LabSearchHitOut])
async def search_lab_tracks(
    q: str,
    user: User = Depends(admin_user),
    s: AsyncSession = Depends(get_session, scope="function"),
) -> list[LabSearchHitOut]:
    hits = await lab.search_library_tracks(s, q)
    return [
        LabSearchHitOut(
            track_id=h.track_id,
            artist=h.artist,
            title=h.title,
            album=h.album,
            kind=h.kind,
            in_lab=h.in_lab,
        )
        for h in hits
    ]


@router.post("/run", response_model=LyricLabOverviewOut)
async def run_lab_stand(
    body: LabRunIn,
    user: User = Depends(admin_user),
    s: AsyncSession = Depends(get_session, scope="function"),
) -> LyricLabOverviewOut:
    await lab.seed_and_start(s, per_bucket=body.per_bucket, reset=body.reset)
    await s.commit()
    lab.ensure_runner_awake()
    return await _overview_out(s)


@router.post("/add-track", response_model=LyricLabOverviewOut)
async def add_track_to_lab(
    body: LabAddTrackIn,
    user: User = Depends(admin_user),
    s: AsyncSession = Depends(get_session, scope="function"),
) -> LyricLabOverviewOut:
    try:
        await lab.enqueue_custom_track(s, body.track_id)
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    await s.commit()
    lab.ensure_runner_awake()
    return await _overview_out(s)


@router.post("/verdict", response_model=LyricLabOverviewOut)
async def save_lab_verdict(
    body: LabVerdictIn,
    user: User = Depends(admin_user),
    s: AsyncSession = Depends(get_session, scope="function"),
) -> LyricLabOverviewOut:
    try:
        await lab.set_verdict(s, body.track_id, body.verdict)
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    await s.commit()
    return await _overview_out(s)


@router.post("/pick-timing", response_model=LyricLabOverviewOut)
async def pick_lab_timing(
    body: LabPickTimingIn,
    user: User = Depends(admin_user),
    s: AsyncSession = Depends(get_session, scope="function"),
) -> LyricLabOverviewOut:
    try:
        await lab.pick_timing_layer(s, body.track_id, body.timing_id)
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    await s.commit()
    return await _overview_out(s)


@router.post("/apply", response_model=LyricLabOverviewOut)
async def apply_lab_track(
    body: LabApplyIn,
    user: User = Depends(admin_user),
    s: AsyncSession = Depends(get_session, scope="function"),
) -> LyricLabOverviewOut:
    try:
        with audit.as_actor("user", user_id=user.id):
            await lab.apply_item(s, body.track_id)
    except LookupError as exc:
        raise HTTPException(404, str(exc)) from exc
    await s.commit()
    return await _overview_out(s)


@router.post("/apply-batch", response_model=LyricLabOverviewOut)
async def apply_lab_batch(
    body: LabApplyBatchIn,
    user: User = Depends(admin_user),
    s: AsyncSession = Depends(get_session, scope="function"),
) -> LyricLabOverviewOut:
    with audit.as_actor("user", user_id=user.id):
        await lab.apply_batch(s, include_unreviewed=body.include_unreviewed)
    await s.commit()
    return await _overview_out(s)


@router.put("/auto-v2", response_model=LyricLabOverviewOut)
async def toggle_auto_v2(
    body: LabAutoV2In,
    user: User = Depends(admin_user),
    s: AsyncSession = Depends(get_session, scope="function"),
) -> LyricLabOverviewOut:
    enabled = await lab.set_auto_v2(s, body.enabled)
    await s.commit()
    if enabled:
        vocal.request_wake()
    return await _overview_out(s)
