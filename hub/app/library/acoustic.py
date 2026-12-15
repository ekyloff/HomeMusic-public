"""Whether two files are the same recording, told by their sound.

Names lie both ways: one song comes as «Марафоны» and as «Marafony (feat. Роки)», and two recordings of one name
and length — the album's and a re-recording — are not the same. The sound does not: Chromaprint (`fpcalc`, a
program on the Hub; nothing goes anywhere, no service is asked) draws a compact picture of a file's first two
minutes that stays almost the same whatever the file is encoded with — an MP3 at 128 and a FLAC of one recording
differ in a few bits of it, two recordings in half.

A file's picture is kept with it (`track_files.chroma`, an upload's `uploads.chroma`): made when the file arrives,
and for the files that were there before by a pass in the background (`fill`). `twin` finds the library's file
that is the same recording as a new one — among the tracks of about its length, so a library is not gone through
whole.
"""

from __future__ import annotations

import asyncio
import bisect
import json
import logging
import shutil
from array import array
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

from sqlalchemy import select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import undefer

from app import host_guard
from app.db import session_scope
from app.identity.recordings import SAME_AUDIO, SIMILAR_AUDIO
from app.library.layout import library_abs
from app.library.probe import yielding
from app.models.library import RecordingLikeness, Track, TrackFile
from app.schema import Schema
from app.tidy.recheck import request

log = logging.getLogger(__name__)

LENGTH_S = 120  # of the file's start that is listened to
# The share of bits two pictures agree in. Measured on a library of 700 files, 17 679 pairs of about one length: two
# recordings agree in 0.4–0.6 (all but eleven pairs); one recording encoded twice — 0.99; and between them stand the
# recordings made over one backing track — a song's version in English 0.86, a cover over the original's music 0.82.
# So «the same recording» is a high bar, and what is only alike is said to be alike, not the same.
ALIKE = 0.80
# Between the two bars nothing was measured: no two encodings of one master fell so low, no two recordings over one
# backing rose so high. A remaster, another master of the record, a radio edit stand there — perhaps one recording,
# perhaps not: what a person hears, not what a number tells (`listen_pairs`).
SHIFT = 80  # frames (≈ 10 s) one file may start later than the other: silence before the music, a cut intro
MIN_OVERLAP = 160  # frames (≈ 20 s) compared at the least
NEAR_S = 8  # a twin is looked for among tracks whose length differs by no more than this
TIMEOUT_S = 60


def available() -> bool:
    return shutil.which("fpcalc") is not None


def pack(values: list[int]) -> bytes:
    return array("I", [v & 0xFFFFFFFF for v in values]).tobytes()


def unpack(data: bytes | None) -> list[int]:
    if not data:
        return []
    a = array("I")
    a.frombytes(data[: len(data) - len(data) % a.itemsize])
    return list(a)


async def of_file(path: Path) -> tuple[bytes, float] | None:
    """The picture of the file's sound and the file's length; None: there is no `fpcalc`, or it could not read the
    file."""
    if not available():
        return None
    try:
        proc = await asyncio.create_subprocess_exec(
            *yielding("fpcalc", "-raw", "-json", "-length", str(LENGTH_S), str(path)),
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        out, _ = await asyncio.wait_for(proc.communicate(), TIMEOUT_S)
        body = json.loads(out or b"{}")
        values = body.get("fingerprint") or []
        if not isinstance(values, list) or len(values) < MIN_OVERLAP // 2:
            return None
        return pack([int(v) for v in values]), float(body.get("duration") or 0)
    except (OSError, TimeoutError, ValueError) as e:
        log.info("fpcalc %s: %r", path.name, e)
        return None


WHOLE_S = 1800  # of a file listened to when two files are laid side by side (`parts`): all of it
_whole: dict[tuple[str, float], tuple[list[int], float]] = {}


async def of_whole(path: Path) -> tuple[list[int], float] | None:
    """The picture of the whole of the file's sound, and the file's length (kept for the Hub's run: a pair is laid
    side by side more than once)."""
    if not available():
        return None
    try:
        key = (str(path), path.stat().st_mtime)
        if key in _whole:
            return _whole[key]
        proc = await asyncio.create_subprocess_exec(
            *yielding("fpcalc", "-raw", "-json", "-length", str(WHOLE_S), str(path)),
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        out, _ = await asyncio.wait_for(proc.communicate(), TIMEOUT_S * 3)
        body = json.loads(out or b"{}")
        values = [int(v) for v in body.get("fingerprint") or []]
        if len(values) < MIN_OVERLAP:
            return None
        if len(_whole) > 60:
            _whole.clear()
        _whole[key] = (values, float(body.get("duration") or 0))
        return _whole[key]
    except (OSError, TimeoutError, ValueError) as e:
        log.info("fpcalc (whole) %s: %r", path.name, e)
        return None


# Where two files of one recording part. A copy with the rude words cut out is the same recording almost everywhere
# — its likeness to the uncut one is as high as that of any two encodings (0.93 and over) — and quite another sound
# for a second or two where the cut is: muted, bleeped, sung over. So the two pictures are laid side by side frame
# by frame, and the places where they agree far less than they do on the whole are the places to listen to.
# Measured: a second of silence put into a copy drops the agreement there to 0.6–0.7 (half a second: to about
# 0.75, at the edge of what is seen); two honest encodings of one master never fell under 0.8 anywhere but at the
# very ends, where fades and silence differ by themselves.
PARTS_WINDOW = 6  # frames (≈ 0.75 s) the agreement is averaged over
PARTS_DROP = 0.15  # how far under the pair's own average a place must fall (0.15: nothing false in fifteen clean pairs)
PARTS_EDGE = 20  # frames at each end that are not looked at
PARTS_MIN_ALIKE = 0.85  # two files less alike than this are not one recording: nothing to lay side by side


def parts(a: list[int], da: float, b: list[int], db: float) -> list[dict[str, float]]:
    """The places where two files of one recording differ: [{at, to — seconds in the first file; other_at, other_to
    — the same place in the second; depth — the agreement there, 0…1}]. Nothing where the two are not one recording
    at all, or do not differ anywhere in particular."""
    if len(a) < MIN_OVERLAP or len(b) < MIN_OVERLAP or not da or not db:
        return []
    best, shift = 0.0, 0
    for sh in range(-SHIFT, SHIFT + 1):  # where the second begins against the first
        x, y = (a[sh:], b) if sh >= 0 else (a, b[-sh:])
        n = min(len(x), len(y), 900)
        if n < MIN_OVERLAP:
            continue
        v = sum(32 - (x[i] ^ y[i]).bit_count() for i in range(0, n, 3)) / (32 * len(range(0, n, 3)))
        if v > best:
            best, shift = v, sh
    x, y = (a[shift:], b) if shift >= 0 else (a, b[-shift:])
    n = min(len(x), len(y))
    agree = [(32 - (x[i] ^ y[i]).bit_count()) / 32 for i in range(n)]
    mean = sum(agree) / n
    if mean < PARTS_MIN_ALIKE:
        return []
    half = PARTS_WINDOW // 2
    smooth = [sum(agree[max(0, i - half): i + half + 1]) / len(agree[max(0, i - half): i + half + 1]) for i in range(n)]
    spans: list[list[float]] = []
    start = None
    for i in range(PARTS_EDGE, n - PARTS_EDGE):
        low = smooth[i] < mean - PARTS_DROP
        if low and start is None:
            start = i
        if start is not None and (not low or i == n - PARTS_EDGE - 1):
            if spans and start - spans[-1][1] < 2 * PARTS_WINDOW:  # two dips of one place
                spans[-1][1], spans[-1][2] = i, min(spans[-1][2], min(smooth[start:i + 1]))
            else:
                spans.append([start, i, min(smooth[start:i + 1])])
            start = None
    dt_a, dt_b = da / len(a), db / len(b)
    off_a, off_b = (shift, 0) if shift >= 0 else (0, -shift)
    # a frame says what sounds a little after it: the place is given a margin on both sides
    return [{"at": max(0.0, round((i + off_a) * dt_a - 0.5, 1)), "to": round((j + off_a) * dt_a + 1.5, 1),
             "other_at": max(0.0, round((i + off_b) * dt_b - 0.5, 1)), "other_to": round((j + off_b) * dt_b + 1.5, 1),
             "depth": round(d, 2)} for i, j, d in spans]


async def loudness(path: Path, at: float, to: float) -> float | None:
    """How loud the file is between two moments (the mean of its samples' sizes), to tell which of two files falls
    silent at a place where they part."""
    try:
        proc = await asyncio.create_subprocess_exec(
            *yielding("ffmpeg", "-v", "error", "-ss", f"{max(0.0, at):.2f}", "-t", f"{max(0.3, to - at):.2f}", "-i",
                      str(path), "-ac", "1", "-ar", "8000", "-f", "s16le", "-"), stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        raw, _ = await asyncio.wait_for(proc.communicate(), TIMEOUT_S)
        samples = array("h")
        samples.frombytes(raw[: len(raw) // 2 * 2])
        return sum(abs(v) for v in samples) / len(samples) if samples else None
    except (OSError, TimeoutError, ValueError) as e:
        log.info("loudness %s: %r", path.name, e)
        return None


class FileGap(Schema):
    """A place where two files of one recording part — what a censor's cut shows as: `at`…`to` in the first file,
    `other_at`…`other_to` in the second (seconds); `quieter` — which of them falls quiet there, if one clearly does
    ("mine" / "other"; laid out as lanes of a page: "upper" / "lower")."""

    at: float
    to: float
    other_at: float
    other_to: float
    depth: float
    quieter: Literal["mine", "other", "upper", "lower"] | None = None


async def differences(mine: Path, other: Path) -> list[FileGap]:
    """Where a file parts with another of the same recording (`parts`), each place with which of the two is the
    quieter there (`quieter`: "mine" / "other" / None — neither clearly): a muted word is a hole in the sound."""
    a, b = await of_whole(mine), await of_whole(other)
    if a is None or b is None:
        return []
    found: list[dict[str, Any]] = await asyncio.to_thread(parts, a[0], a[1], b[0], b[1])
    out = []
    for g in found:
        x, y = await loudness(mine, g["at"], g["to"]), await loudness(other, g["other_at"], g["other_to"])
        out.append(FileGap(**g, quieter=None if not x or not y else "mine" if x * 1.4 < y else "other" if y * 1.4 < x else None))
    return out


def clock(s: float) -> str:
    return f"{int(s) // 60}:{int(s) % 60:02d}"


_ANCHOR_FRAMES = 32
_ANCHOR_BYTES = _ANCHOR_FRAMES * 4
# 0.65 bit-agreement threshold on the 32-frame (1024-bit) coarse anchor: 100% recall on real pairs >= ALIKE (0.80).
_ANCHOR_MAX_DIFF = int(_ANCHOR_FRAMES * 32 * (1.0 - 0.65))


def likeness(a: list[int] | bytes, b: list[int] | bytes) -> float:
    """How alike two pictures are, 0…1: the share of bits that agree where they overlap, at the shift at which they
    agree most. Uses a 32-frame coarse anchor filter before full-length exact bit verification."""
    ab = a if isinstance(a, bytes) else pack(a)
    bb = b if isinstance(b, bytes) else pack(b)
    na, nb = len(ab) // 4, len(bb) // 4
    if not na or not nb:
        return 0.0
    need = min(MIN_OVERLAP, min(na, nb) * 3 // 4)
    min_len = min(na, nb)
    if min_len >= 2 * SHIFT + _ANCHOR_FRAMES:
        b_pos = min_len // 2 - _ANCHOR_FRAMES // 2
        anchor_b = int.from_bytes(bb[b_pos * 4 : b_pos * 4 + _ANCHOR_BYTES], "little")
        ab_mv = memoryview(ab)
        shifts: list[int] = []
        for shift in range(-SHIFT, SHIFT + 1):
            a_off = (b_pos + shift) * 4
            if (int.from_bytes(ab_mv[a_off : a_off + _ANCHOR_BYTES], "little") ^ anchor_b).bit_count() <= _ANCHOR_MAX_DIFF:
                shifts.append(shift)
        if not shifts:
            return 0.0
    else:
        shifts = list(range(-SHIFT, SHIFT + 1))

    x, y = int.from_bytes(ab[: na * 4], "little"), int.from_bytes(bb[: nb * 4], "little")
    best = 0.0
    for shift in shifts:
        if shift >= 0:
            n, u, v = min(na - shift, nb), x >> (32 * shift), y
        else:
            n, u, v = min(na, nb + shift), x, y >> (32 * -shift)
        if n < need or n <= 0:
            continue
        wrong = ((u ^ v) & ((1 << (32 * n)) - 1)).bit_count()
        best = max(best, 1.0 - wrong / (32.0 * n))
        if best > 0.98:
            break
    return best


def contains(full: list[int] | bytes, clip: list[int] | bytes) -> float:
    """Best bit-agreement (0..1) of a shorter excerpt `clip` (e.g. a 30s catalog preview) sliding anywhere across
    `full`. Uses a coarse stride-4 sweep followed by exact +/-4 frame refinement (~2-3 ms for a full song)."""
    fb = full if isinstance(full, bytes) else pack(full)
    cb = clip if isinstance(clip, bytes) else pack(clip)
    nf, nc = len(fb) // 4, len(cb) // 4
    if nf < 40 or nc < 40:
        return 0.0
    if nf < nc:
        fb, cb, nf, nc = cb, fb, nc, nf
    # Trim 12 frames (~1.5s) from both ends of the preview clip to avoid fade-in / fade-out mismatch.
    trim = 12 if nc > 100 else 0
    if trim:
        cb = cb[trim * 4 : (nc - trim) * 4]
        nc -= 2 * trim
    x = int.from_bytes(fb[: nf * 4], "little")
    y = int.from_bytes(cb[: nc * 4], "little")
    mask = (1 << (32 * nc)) - 1
    max_shift = nf - nc
    best = 0.0
    best_pos = 0
    for shift in range(0, max_shift + 1, 4):
        wrong = (((x >> (32 * shift)) ^ y) & mask).bit_count()
        score = 1.0 - wrong / (32.0 * nc)
        if score > best:
            best = score
            best_pos = shift
            if best > 0.96:
                break
    lo = max(0, best_pos - 4)
    hi = min(max_shift, best_pos + 4)
    for shift in range(lo, hi + 1):
        wrong = (((x >> (32 * shift)) ^ y) & mask).bit_count()
        score = 1.0 - wrong / (32.0 * nc)
        if score > best:
            best = score
    return best


async def twin(s: AsyncSession, chroma: bytes | None, duration_s: float | None) -> tuple[Track, TrackFile, float] | None:
    """The library's file that sounds like this picture: (its track, the file, how alike) — the likest of them,
    when it is alike at least `ALIKE`. `SAME_AUDIO` and over is the same recording; between the two it is a recording
    over the same music (a version in another language, a cover over the original's backing)."""
    if not chroma:
        return None
    q = select(Track, TrackFile).join(TrackFile, TrackFile.track_id == Track.id).where(TrackFile.chroma.is_not(None))
    if duration_s:
        q = q.where(Track.duration_s.is_(None) | Track.duration_s.between(int(duration_s) - NEAR_S, int(duration_s) + NEAR_S))
    rows = (await s.execute(q.options(undefer(TrackFile.chroma)).order_by(TrackFile.id.desc()))).all()

    def best() -> tuple[int, float]:
        at, top = -1, 0.0
        for i, (_, f) in enumerate(rows):
            v = likeness(chroma, f.chroma or b"")
            if v > top:
                at, top = i, v
        return at, top

    at, top = await asyncio.to_thread(best)
    return (rows[at][0], rows[at][1], top) if at >= 0 and top >= ALIKE else None


_BATCH = 200  # new files compared at a go; what was found is written down after each
API_BUDGET = 30  # new files a page's request compares itself; more — the worker's pass does it (`refresh`)
_lock = asyncio.Lock()


def _pairs(new: list[tuple[int, int, int, bytes]], every: list[tuple[int, int, int, bytes]], known: set[int]) -> list[tuple[int, int, float]]:
    """The pairs of files of two tracks that sound alike (`ALIKE` and over) — (file, file, likeness), the lower id
    first — each of a new file and another of about its length (`every` is sorted by length): (file id, track id,
    seconds, picture) each. A new file is compared with the ones compared before (`known`) and the new ones before
    it — so a pair is compared once."""
    lengths = [d for _, _, d, _ in every]
    fresh = {f for f, _, _, _ in new}
    out = []
    for fa, ta, da, ca in new:
        lo, hi = (0, len(every)) if not da else (bisect.bisect_left(lengths, da - NEAR_S), bisect.bisect_right(lengths, da + NEAR_S))
        for fb, tb, db, cb in every[lo:hi]:
            if ta == tb or not (fb in known or (fb in fresh and fb < fa)) or (da and db and abs(db - da) > NEAR_S):
                continue
            if (v := likeness(ca, cb)) >= ALIKE:
                out.append((min(fa, fb), max(fa, fb), round(v, 4)))
    return out


async def compare_new(budget: int | None = API_BUDGET) -> int:
    """Compare the files not compared yet with the files of about their length, and keep what is alike
    (`RecordingLikeness`). `budget`: at most so many new files now (a page's request: a few; the worker's pass:
    all, by batches) — none at all if there are more, the rest wait for the pass. Returns how many were compared."""
    async with _lock:  # one comparing at a time
        async with session_scope() as db:
            pending_q = select(TrackFile.id).where(TrackFile.chroma.is_not(None), TrackFile.compared.is_(False))
            if budget is not None:
                pending_q = pending_q.limit(budget + 1)
            pending_ids = list(await db.scalars(pending_q))
            if not pending_ids or (budget is not None and len(pending_ids) > budget):
                return 0
            files = (await db.execute(select(TrackFile.id, TrackFile.track_id, Track.duration_s, TrackFile.compared)
                                      .join(Track, Track.id == TrackFile.track_id).where(TrackFile.chroma.is_not(None)))).all()
        new = sorted(f for f, _, _, done in files if not done)
        if not new or (budget is not None and len(new) > budget):
            return 0
        async with session_scope() as db:
            pictures = dict((await db.execute(select(TrackFile.id, TrackFile.chroma).where(TrackFile.chroma.is_not(None)))).all())
        every = sorted(((f, t, d or 0, pictures[f]) for f, t, d, _ in files if pictures.get(f)), key=lambda x: x[2])
        by_id = {x[0]: x for x in every}
        known = {f for f, _, _, done in files if done}
        for k in range(0, len(new), _BATCH):
            ids = new[k:k + _BATCH]
            found = await asyncio.to_thread(_pairs, [by_id[f] for f in ids if f in by_id], every, set(known))
            async with session_scope() as db:
                if found:
                    q = insert(RecordingLikeness).values([{"file_a": a, "file_b": b, "likeness": v} for a, b, v in found])
                    await db.execute(q.on_conflict_do_update(index_elements=["file_a", "file_b"],
                                                             set_={"likeness": q.excluded.likeness}))
                await db.execute(update(TrackFile).where(TrackFile.id.in_(ids)).values(compared=True))
            known.update(ids)
            if len(new) > _BATCH:
                log.info("likeness: %d of %d new files compared", min(k + _BATCH, len(new)), len(new))
                await asyncio.sleep(1)  # the rest of the process breathes between batches
        return len(new)


async def _alike(at_least: float, below: float = 2.0, *, main_only: bool = False) -> list[tuple[int, int, float]]:
    """Pairs of tracks whose files sound alike within the bounds: (track, track, likeness), the likest pair of
    files of each two tracks."""

    fa, fb = TrackFile.__table__.alias("fa"), TrackFile.__table__.alias("fb")
    query = (select(fa.c.track_id, fb.c.track_id, RecordingLikeness.likeness)
             .join(fa, fa.c.id == RecordingLikeness.file_a).join(fb, fb.c.id == RecordingLikeness.file_b)
             .where(RecordingLikeness.likeness >= at_least, RecordingLikeness.likeness < below, fa.c.track_id != fb.c.track_id))
    if main_only:
        query = query.where(fa.c.main, fb.c.main)
    async with session_scope() as db:
        rows = (await db.execute(query)).all()
    best: dict[tuple[int, int], float] = {}
    for a, b, v in rows:
        key = (min(a, b), max(a, b))
        best[key] = max(best.get(key, 0.0), v)
    return [(a, b, v) for (a, b), v in best.items()]


async def doubles(s: AsyncSession | None = None, *, budget: int | None = API_BUDGET, main_only: bool = False) -> list[list[int]]:
    """The tracks that are one recording twice or more: groups of track ids, each of files that sound the same
    (`SAME_AUDIO`). The files not compared yet are compared first, within `budget` (`compare_new`). `s` is not used: the
    comparing holds no connection."""
    await compare_new(budget)
    group: dict[int, int] = {}

    def top(x: int) -> int:
        group.setdefault(x, x)
        while group[x] != x:
            group[x] = group[group[x]]
            x = group[x]
        return x

    for a, b, _ in await _alike(SAME_AUDIO, main_only=main_only):
        group[top(b)] = top(a)
    out: dict[int, list[int]] = {}
    for tid in list(group):
        out.setdefault(top(tid), []).append(tid)
    return sorted(sorted(g) for g in out.values() if len(g) > 1)


async def listen_pairs() -> list[tuple[int, int, float]]:
    """Pairs of tracks between `SIMILAR_AUDIO` and `SAME_AUDIO`."""
    return sorted(await _alike(SIMILAR_AUDIO, SAME_AUDIO, main_only=True), key=lambda x: -x[2])


async def main_file_pairs() -> dict[tuple[int, int], float]:
    return {(a, b): score for a, b, score in await _alike(SIMILAR_AUDIO, main_only=True)}


@dataclass(frozen=True)
class MainPair:
    files: tuple[int, int]
    score: float


async def main_pairs_for(s: AsyncSession, track_id: int, *, persist: bool = True) -> dict[tuple[int, int], MainPair]:
    """Exact acoustic main-file peers for `track_id` (`score >= SIMILAR_AUDIO`).

    When `TrackFile.compared` is already True, reads persisted hits from `RecordingLikeness` and compares only
    against peers whose `compared` flag is still False (O(1) in the steady state, 100% exact). For a new
    uncompared file, compares against all duration-window peers off the event loop, persists hits `>= ALIKE` into
    `RecordingLikeness`, and marks `compared = True`.
    """
    seed = (await s.execute(
        select(TrackFile.id, Track.duration_s, TrackFile.chroma, TrackFile.compared)
        .join(Track, Track.id == TrackFile.track_id)
        .where(TrackFile.track_id == track_id, TrackFile.main.is_(True))
    )).one_or_none()
    if seed is None or not seed.chroma:
        return {}

    fa = TrackFile.__table__.alias("peer_file")
    known_a = (await s.execute(
        select(RecordingLikeness.file_b, fa.c.track_id, fa.c.main, RecordingLikeness.likeness)
        .join(fa, fa.c.id == RecordingLikeness.file_b)
        .where(RecordingLikeness.file_a == seed.id, fa.c.track_id != track_id)
    )).all()
    known_b = (await s.execute(
        select(RecordingLikeness.file_a, fa.c.track_id, fa.c.main, RecordingLikeness.likeness)
        .join(fa, fa.c.id == RecordingLikeness.file_a)
        .where(RecordingLikeness.file_b == seed.id, fa.c.track_id != track_id)
    )).all()

    old: dict[int, float] = {}
    scores: dict[tuple[int, int], MainPair] = {}
    for file_id, peer_tid, is_main, score in (*known_a, *known_b):
        old[file_id] = score
        if is_main and score >= SIMILAR_AUDIO:
            if track_id < peer_tid:
                scores[track_id, peer_tid] = MainPair((seed.id, file_id), score)
            else:
                scores[peer_tid, track_id] = MainPair((file_id, seed.id), score)

    query = (
        select(TrackFile.id, TrackFile.track_id, TrackFile.main, TrackFile.chroma)
        .join(Track, Track.id == TrackFile.track_id)
        .where(TrackFile.track_id != track_id, TrackFile.chroma.is_not(None))
    )
    if seed.compared:
        query = query.where(TrackFile.compared.is_(False), TrackFile.main.is_(True))
    if seed.duration_s:
        query = query.where(
            Track.duration_s.is_(None)
            | Track.duration_s.between(seed.duration_s - NEAR_S, seed.duration_s + NEAR_S)
        )
    elif not seed.compared and len(seed.chroma) >= 900 * 4:
        query = query.where(Track.duration_s.is_(None) | (Track.duration_s >= LENGTH_S - NEAR_S))
    rows = (await s.execute(query)).all()
    if not rows:
        if not seed.compared and persist:
            await s.execute(update(TrackFile).where(TrackFile.id == seed.id).values(compared=True))
        return scores

    seed_chroma = seed.chroma

    def compare_files() -> tuple[list[tuple[int, int, float]], list[tuple[int, int, float]]]:
        hits_all: list[tuple[int, int, float]] = []
        main_hits: list[tuple[int, int, float]] = []
        for file_id, peer_tid, is_main, picture in rows:
            if not picture or file_id in old:
                continue
            score = likeness(seed_chroma, picture)
            if score >= ALIKE:
                hits_all.append((min(seed.id, file_id), max(seed.id, file_id), round(score, 4)))
            if is_main and score >= SIMILAR_AUDIO:
                main_hits.append((file_id, peer_tid, score))
        return hits_all, main_hits

    hits_all, main_hits = await asyncio.to_thread(compare_files)
    for file_id, peer_tid, score in main_hits:
        if track_id < peer_tid:
            scores[track_id, peer_tid] = MainPair((seed.id, file_id), score)
        else:
            scores[peer_tid, track_id] = MainPair((file_id, seed.id), score)

    if persist and (not seed.compared or hits_all):
        if hits_all:
            q = insert(RecordingLikeness).values([
                {"file_a": a, "file_b": b, "likeness": v} for a, b, v in hits_all
            ])
            await s.execute(q.on_conflict_do_update(
                index_elements=["file_a", "file_b"], set_={"likeness": q.excluded.likeness},
            ))
        if not seed.compared:
            await s.execute(update(TrackFile).where(TrackFile.id == seed.id).values(compared=True))
    return scores


async def refresh() -> list[list[int]]:
    """The worker's pass: every new file compared (`doubles` with no budget)."""
    return await doubles(budget=None)


async def loop() -> None:
    """The worker compares the new files now and then, so a page's request finds the groups ready."""
    while True:
        if not host_guard.paused():
            try:
                await refresh()
            except Exception:
                log.exception("doubles: the pass failed")
        await asyncio.sleep(600)


async def fill(s: AsyncSession, limit: int = 100) -> int:
    """Draw the pictures of the library's files that have none yet (the ones there before the Hub drew them), the
    newest first. Returns how many were drawn; a file that cannot be read is marked so it is not tried again."""
    if not available():
        return 0
    files = list((await s.execute(select(TrackFile).where(TrackFile.chroma.is_(None)).order_by(TrackFile.id.desc())
                                  .limit(limit))).scalars())
    n = 0
    affected = set()
    for f in files:
        got = await of_file(library_abs(f.path))
        f.chroma = got[0] if got else b""  # empty: tried, nothing to draw
        if got and f.main:
            affected.add(f.track_id)
        n += 1 if got else 0
    await s.flush()

    await request(s, affected)
    return n
