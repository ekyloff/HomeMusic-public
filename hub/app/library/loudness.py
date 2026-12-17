"""EBU R128 integrated loudness, sample peak, and leading/trailing silence boundaries via ffmpeg.

Measured in a single ffmpeg pass (`ebur128=peak=sample,silencedetect=n=-60dB:d=0.25`) on import and gently
backfilled for existing library files obeying `app.background_policy`.
"""

from __future__ import annotations

import asyncio
import logging
import math
import re
from dataclasses import dataclass
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError

from app import background_policy, host_guard
from app.db import session_scope
from app.library import probe
from app.library.layout import library_abs
from app.models.base import utcnow
from app.models.library import TrackFile

log = logging.getLogger(__name__)

BATCH_SIZE = 10
SILENCE_NOISE_DB = -60
SILENCE_MIN_S = 0.25
# Safety cap: never trim more than 35% of a track's duration as leading/trailing silence (ambient intros/outros).
MAX_TRIM_SHARE = 0.35

_INTEGRATED_RE = re.compile(r"Summary:\s*.*?^\s*I:\s*(-?[\d.]+)\s*LUFS", re.MULTILINE | re.DOTALL)
_PEAK_RE = re.compile(r"^\s*Peak:\s*(-?[\d.]+)\s*dBFS", re.MULTILINE)
_SILENCE_START_RE = re.compile(r"silence_start:\s*(-?[\d.]+)")
_SILENCE_END_RE = re.compile(r"silence_end:\s*(-?[\d.]+)")
_DURATION_RE = re.compile(r"Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)")


@dataclass(frozen=True, slots=True)
class LoudnessInfo:
    loudness_lufs: float | None = None
    sample_peak: float | None = None
    music_start_ms: int | None = None
    music_end_ms: int | None = None


def _parse_duration_s(stderr: str) -> float | None:
    m = _DURATION_RE.search(stderr)
    if not m:
        return None
    h, mn, sec = int(m.group(1)), int(m.group(2)), float(m.group(3))
    val = h * 3600 + mn * 60 + sec
    return val if math.isfinite(val) and val > 0 else None


def parse_loudness_stderr(stderr: str, duration_s: float | None = None) -> LoudnessInfo:
    """Parse ffmpeg `ebur128=peak=sample,silencedetect` stderr into normalized metrics."""
    lufs: float | None = None
    if m := _INTEGRATED_RE.search(stderr):
        v = float(m.group(1))
        if math.isfinite(v) and -70.0 <= v <= 6.0:
            lufs = round(v, 2)

    peak: float | None = None
    # Take the last Peak: line (inside Summary block)
    peak_matches = _PEAK_RE.findall(stderr)
    if peak_matches:
        v_db = float(peak_matches[-1])
        if math.isfinite(v_db) and -90.0 <= v_db <= 12.0:
            peak = round(max(0.0001, min(10.0, 10.0 ** (v_db / 20.0))), 4)

    dur = duration_s if duration_s and duration_s > 0 else _parse_duration_s(stderr)

    # Collect (start_s, end_s | None) silence intervals in chronological order
    intervals: list[tuple[float, float | None]] = []
    cur_start: float | None = None
    for line in stderr.splitlines():
        if ms := _SILENCE_START_RE.search(line):
            cur_start = max(0.0, float(ms.group(1)))
        elif me := _SILENCE_END_RE.search(line):
            end_s = max(0.0, float(me.group(1)))
            start_s = cur_start if cur_start is not None else 0.0
            intervals.append((start_s, end_s))
            cur_start = None
    if cur_start is not None:
        intervals.append((cur_start, None))

    music_start_ms: int | None = None
    music_end_ms: int | None = None
    if dur and dur > 1.0:
        max_trim_s = dur * MAX_TRIM_SHARE
        start_s = 0.0
        if intervals:
            first_start, first_end = intervals[0]
            if first_start <= 0.08 and first_end is not None and 0.0 < first_end <= max_trim_s:
                start_s = first_end
        end_s = dur
        if intervals:
            last_start, last_end = intervals[-1]
            reaches_end = last_end is None or last_end >= dur - 0.15
            if reaches_end and last_start > start_s + 1.0 and (dur - last_start) <= max_trim_s:
                end_s = last_start
        music_start_ms = round(start_s * 1000)
        music_end_ms = round(end_s * 1000)

    return LoudnessInfo(
        loudness_lufs=lufs,
        sample_peak=peak,
        music_start_ms=music_start_ms,
        music_end_ms=music_end_ms,
    )


async def analyze(path: Path | str, *, duration_s: float | None = None, timeout: float = 90.0) -> LoudnessInfo:
    """Measure integrated LUFS, sample peak, and leading/trailing silence boundaries of an audio file."""
    p = Path(path)
    if not p.is_file():
        return LoudnessInfo()
    flt = f"ebur128=peak=sample,silencedetect=n={SILENCE_NOISE_DB}dB:d={SILENCE_MIN_S}"
    code, _out, err = await probe._run(
        probe.ffmpeg_bin(),
        "-nostdin",
        "-hide_banner",
        "-i",
        str(p),
        "-vn",
        "-af",
        flt,
        "-f",
        "null",
        "-",
        timeout=timeout,
    )
    if code != 0:
        log.debug("loudness: ffmpeg exited %s for %s", code, p.name)
        return LoudnessInfo()
    return parse_loudness_stderr(err.decode("utf-8", "replace"), duration_s=duration_s)


async def backfill_batch(limit: int = BATCH_SIZE) -> int:
    """Compute EBU R128 + silence metrics for a batch of unanalyzed library files."""
    async with session_scope() as s:
        rows = (
            await s.execute(
                select(TrackFile.id, TrackFile.path)
                .where(TrackFile.main.is_(True), TrackFile.loudness_checked_at.is_(None))
                .order_by(TrackFile.id.desc())
                .limit(limit)
            )
        ).all()
    if not rows:
        return 0

    results: list[tuple[int, LoudnessInfo]] = []
    for file_id, rel_path in rows:
        if host_guard.paused():
            break
        try:
            info = await analyze(library_abs(rel_path))
        except (probe.ProbeError, TimeoutError, OSError, ValueError) as exc:
            log.debug("loudness: analyze failed for file %s: %r", file_id, exc)
            info = LoudnessInfo()
        results.append((file_id, info))

    if not results:
        return 0
    now = utcnow()
    async with session_scope() as s:
        ids = [fid for fid, _ in results]
        files = {f.id: f for f in await s.scalars(select(TrackFile).where(TrackFile.id.in_(ids)))}
        for fid, info in results:
            f = files.get(fid)
            if f is None:
                continue
            f.loudness_lufs = info.loudness_lufs
            f.sample_peak = info.sample_peak
            f.music_start_ms = info.music_start_ms
            f.music_end_ms = info.music_end_ms
            f.loudness_checked_at = now
    return len(results)


async def loop() -> None:
    """Gentle background loop backfilling EBU R128 loudness and silence trims for existing library files."""
    await asyncio.sleep(35)
    while True:
        policy = await background_policy.sleep_until_allowed()
        if policy is None:
            continue
        if host_guard.paused():
            await asyncio.sleep(30)
            continue
        delay = 600
        try:
            n = await backfill_batch()
            if host_guard.paused():
                delay = 30
            elif n >= BATCH_SIZE:
                delay = 8
            elif n > 0:
                delay = 60
        except (OSError, RuntimeError, ValueError, SQLAlchemyError):
            log.exception("loudness backfill failed")
            delay = 300
        await asyncio.sleep(delay)
