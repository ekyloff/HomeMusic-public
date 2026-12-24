"""GPU vocal intelligence inside `embedder`:
1. Vocal stem separation via `BS-RoFormer` (`roformer-model-bs-roformer-vocals-revive-v3e-by-unwa`, batched fp16).
2. Word-level speech recognition via `faster-whisper` (`CTranslate2` `large-v3-turbo`, `BatchedInferencePipeline` + VAD).
3. Cut/shortened version detection + phoneme-level forced alignment via Meta `MMS_FA` (`torchaudio.pipelines.MMS_FA`).
4. Audio censorship detection on the isolated vocal stem (muted/silenced words and ~1 kHz bleep tones).

Respects the same GPU VRAM guard (`pick_device` / `nvidia-smi`) and unloads models on idle. When `EMBEDDER_MODEL=fake`,
runs a fast deterministic fake pipeline so unit tests require no model downloads or GPU.
"""

from __future__ import annotations

import asyncio
import base64
import gc
import importlib
import json
import logging
import re
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path

import numpy as np

from .audio import AudioError, _run
from .config import Settings
from .memory import reclaim_memory, trim_heap
from .models import GpuBusy, _drop_page_cache, cuda_supports_fp16, ensure_gpu_idle, gpu_status, own_gpu_mb, pick_device
from .vocal_align import (
    WHISPER_SR,
    AlignmentOut,
    CensorHit,
    TrimSpan,
    WordStamp,
    _tokenize_line,
    align_lyrics,
    detect_censor_hits,
    detect_trimmed_slice,
    estimate_mms_window_ms,
    whisper_match_ratio,
)
from .vocal_models import (
    ROFORMER_MODEL,
    ROFORMER_SR,
    force_align_mms,
    load_mms_fa,
    load_roformer,
    separate_vocals_roformer,
)

__all__ = [
    "AlignmentOut",
    "CensorHit",
    "TrimSpan",
    "VocalEngine",
    "VocalResult",
    "WordStamp",
    "align_lyrics",
    "analyze_bytes",
    "decode_stereo",
    "detect_censor_hits",
    "detect_trimmed_slice",
    "whisper_match_ratio",
]

log = logging.getLogger("embedder.vocal")

DEMUCS_SR = ROFORMER_SR
WHISPER_BATCH_CUDA = 16
MAX_VOCAL_SECONDS = 600.0  # cap at 10 minutes per track
WHISPER_MODEL = "turbo"  # faster-whisper large-v3-turbo (CTranslate2)
VOCAL_RATIO_INSTRUMENTAL = 0.04
UTIL_CHECK_INTERVAL_S = 25.0
UTIL_SETTLE_S = 1.8
PERIODIC_TRIM_EVERY = 15
VOCAL_BATCH_HOLD_S = 45.0

_HALLUCINATION_RE = re.compile(
    r"(?:субтитр\w*\s+(?:с?делал|создавал|подготовил|добавил)\w*|редактор\s+субтитр\w*|dimatorzok"
    r"|продолжение\s+следует|подписывайтесь\s+на\s+(?:мой\s+)?канал|спасибо\s+за\s+просмотр"
    r"|thanks?\s+for\s+watching|please\s+subscribe|like\s+and\s+subscribe"
    r"|ご\s*視\s*聴\s*あ\s*り\s*が\s*と\s*う|mbc\s*뉴스)",
    re.I,
)


CENSOR_WINDOW_PAD_MS = 4000


def _merge_censor_windows(windows: list[dict[str, object]], total_ms: int) -> list[tuple[int, int]]:
    """Merge overlapping padded [start - 4s, end + 4s] spans around watched words into disjoint slices."""
    spans: list[tuple[int, int]] = []
    for w in windows:
        raw_t = w.get("t")
        raw_end = w.get("end")
        t0 = int(raw_t) if isinstance(raw_t, int | float) else 0
        t1 = int(raw_end) if isinstance(raw_end, int | float) else (t0 + 300)
        if t1 <= t0:
            t1 = t0 + 250
        lo = max(0, t0 - CENSOR_WINDOW_PAD_MS)
        hi = min(total_ms, t1 + CENSOR_WINDOW_PAD_MS)
        if hi > lo:
            spans.append((lo, hi))
    if not spans:
        return []
    spans.sort()
    merged: list[tuple[int, int]] = [spans[0]]
    for lo, hi in spans[1:]:
        prev_lo, prev_hi = merged[-1]
        if lo <= prev_hi + 1000:
            merged[-1] = (prev_lo, max(prev_hi, hi))
        else:
            merged.append((lo, hi))
    return merged


@dataclass(frozen=True)
class VocalResult:
    vocal_ratio: float
    language: str | None
    words: list[WordStamp]
    alignment: AlignmentOut


async def decode_stereo(path: Path, *, sr: int = DEMUCS_SR, max_s: float = MAX_VOCAL_SECONDS) -> np.ndarray:
    """Decode up to `max_s` seconds as `(2, samples)` float32 stereo for BS-RoFormer."""
    code, out, err = await _run(
        "ffmpeg", "-threads", "1", "-nostdin", "-v", "error", "-t", f"{max_s:.2f}", "-i", str(path),
        "-vn", "-ac", "2", "-ar", str(sr), "-f", "f32le", "-",
    )
    if code != 0:
        raise AudioError(f"stereo decode failed: {err.decode(errors='replace').strip()[-300:]}")
    raw = np.frombuffer(out, dtype=np.float32)
    n = (len(raw) // 2) * 2
    if n < sr * 2:
        raise AudioError("too short for vocal analysis")
    return raw[:n].reshape(-1, 2).T.copy()


def _resample_linear(mono: np.ndarray, src_sr: int, dst_sr: int) -> np.ndarray:
    if src_sr == dst_sr or len(mono) == 0:
        return mono.astype(np.float32, copy=False)
    dst_len = max(1, round(len(mono) * dst_sr / src_sr))
    xp = np.linspace(0.0, 1.0, len(mono), endpoint=False)
    x = np.linspace(0.0, 1.0, dst_len, endpoint=False)
    return np.interp(x, xp, mono).astype(np.float32)


def _compute_vocal_ratio(mix_mono: np.ndarray, vocal_mono: np.ndarray) -> float:
    """Estimate vocal prominence (0..1) from RMS ratio between isolated vocal stem and full mix."""
    mix_rms = float(np.sqrt(np.mean(mix_mono.astype(np.float64) ** 2)))
    voc_rms = float(np.sqrt(np.mean(vocal_mono.astype(np.float64) ** 2)))
    if mix_rms < 1e-6:
        return 0.0
    return round(min(1.0, voc_rms / mix_rms), 4)


class VocalEngine:
    """Lazy-loaded GPU BS-RoFormer + faster-whisper + MMS_FA engine with idle VRAM unloading."""

    def __init__(self, settings: Settings) -> None:
        self.s = settings
        self.lock = asyncio.Lock()
        self._roformer = None
        self._roformer_chunk = 352800
        self._mms_bundle = None
        self._whisper_model = None
        self._whisper = None
        self._device: str | None = None
        self._last_used = 0.0
        self._last_util_check = 0.0
        self._baseline_other_mb: int | None = None
        self._ct2_vram_mb = 0
        self._ct2_calibrated = False
        self._tracks_since_trim = 0
        # set by `POST /admin/unload`: blocks loading new vocal models until it expires or `/admin/resume`
        self._paused_until = 0.0

    @property
    def is_loaded(self) -> bool:
        return self._roformer is not None or self._whisper is not None or self._mms_bundle is not None

    def paused(self) -> bool:
        return time.monotonic() < self._paused_until

    def active_or_warm(self, hold_s: float = VOCAL_BATCH_HOLD_S) -> bool:
        """True while analyzing a track or between back-to-back tracks of an active vocal job, preventing 7 GB model ping-pong."""
        return self.lock.locked() or (
            self.is_loaded and not self.paused() and (time.monotonic() - self._last_used) < hold_s
        )

    @property
    def paused_s(self) -> float:
        return max(0.0, self._paused_until - time.monotonic())

    def pause(self, seconds: float = 120.0) -> None:
        if seconds > 0:
            self._paused_until = max(self._paused_until, time.monotonic() + float(seconds))

    def resume(self) -> None:
        self._paused_until = 0.0

    def close(self) -> None:
        if (
            self._roformer is not None
            or self._whisper is not None
            or self._whisper_model is not None
            or self._mms_bundle is not None
        ):
            self._roformer = None
            self._mms_bundle = None
            self._whisper = None
            self._whisper_model = None
            self._ct2_vram_mb = 0
            self._ct2_calibrated = False
            self._tracks_since_trim = 0
            self._baseline_other_mb = None
            gc.collect()
            if self._device == "cuda":
                torch = importlib.import_module("torch")
                torch.cuda.empty_cache()
            trim_heap()
            self._device = None
            log.info("vocal models unloaded")

    def _maybe_periodic_trim(self) -> bool:
        """Periodically reclaim freed Python/glibc heap during long uninterrupted runs without unloading models."""
        self._tracks_since_trim += 1
        if self._tracks_since_trim < PERIODIC_TRIM_EVERY:
            return False
        self._tracks_since_trim = 0
        gc.collect()
        trim_heap()
        return True

    async def unload(self) -> None:
        if not self.is_loaded and not self.lock.locked():
            return
        async with self.lock:
            if self.is_loaded:
                await asyncio.to_thread(self.close)
                await asyncio.to_thread(reclaim_memory, "1G")

    async def maybe_unload(self) -> None:
        idle = self.s.idle_unload_s > 0 and time.monotonic() - self._last_used > self.s.idle_unload_s
        if self.is_loaded and (idle or self.paused()) and not self.lock.locked():
            await self.unload()

    def _ensure_loaded(self):
        if self.paused():
            raise GpuBusy(f"vocal models paused by host for another {self.paused_s:.0f}s")
        if (
            self._roformer is not None
            and self._whisper is not None
            and self._mms_bundle is not None
            and self._device is not None
        ):
            return self._roformer, self._roformer_chunk, self._whisper, self._mms_bundle, self._device
        fw = importlib.import_module("faster_whisper")

        device = pick_device(self.s)
        whisper_model_name = self.s.whisper_model or WHISPER_MODEL
        compute_type = "float16" if device == "cuda" and cuda_supports_fp16() else "int8"
        st_before_all = gpu_status() if device == "cuda" else None
        if st_before_all is not None:
            self._baseline_other_mb = max(0, st_before_all.used_mb - own_gpu_mb())
        log.info(
            "loading BS-RoFormer (%s) + faster-whisper (%s, %s) + MMS_FA on %s",
            ROFORMER_MODEL, whisper_model_name, compute_type, device,
        )
        roformer, chunk_size = load_roformer(self.s.models_dir, device)
        mms_bundle = load_mms_fa(self.s.models_dir, device)
        st_before_ct2 = gpu_status() if device == "cuda" else None
        whisper_model = fw.WhisperModel(
            whisper_model_name,
            device=device,
            compute_type=compute_type,
            cpu_threads=self.s.cpu_threads,
            download_root=str(self.s.models_dir / "hf"),
        )
        asr = fw.BatchedInferencePipeline(model=whisper_model)
        st_after_ct2 = gpu_status() if device == "cuda" else None
        if st_before_ct2 is not None and st_after_ct2 is not None:
            self._ct2_vram_mb = max(0, st_after_ct2.used_mb - st_before_ct2.used_mb)
        self._ct2_calibrated = False
        # Drop checkpoint file pages from host page cache once weights reside on GPU.
        for base in (self.s.models_dir / "hf", self.s.models_dir / "torch", self.s.models_dir / "roformer"):
            if base.is_dir():
                for p in base.rglob("*"):
                    if p.is_file() and p.suffix in (".safetensors", ".bin", ".pt", ".ckpt"):
                        _drop_page_cache(str(p))
        self._roformer = roformer
        self._roformer_chunk = chunk_size
        self._mms_bundle = mms_bundle
        self._whisper_model = whisper_model
        self._whisper = asr
        self._device = device
        return roformer, chunk_size, asr, mms_bundle, device

    def _transcribe_sync(self, vocal_16k: np.ndarray, asr, language: str | None) -> tuple[list[WordStamp], str | None]:
        lang_arg = language if language in ("ru", "en", "ja", "uk", "ko", "zh", "de", "fr", "es", "it") else None
        batch_size = (WHISPER_BATCH_CUDA if cuda_supports_fp16() else 4) if self._device == "cuda" else 4
        segments, info = asr.transcribe(
            vocal_16k,
            batch_size=batch_size,
            language=lang_arg,
            task="transcribe",
            word_timestamps=True,
            vad_filter=True,
            vad_parameters={"min_silence_duration_ms": 500},
            condition_on_previous_text=False,
        )
        words: list[WordStamp] = []
        for seg in segments:
            seg_text = str(getattr(seg, "text", "") or "")
            if _HALLUCINATION_RE.search(seg_text):
                continue
            seg_words = getattr(seg, "words", None) or []
            if seg_words:
                for sw in seg_words:
                    toks = _tokenize_line(str(getattr(sw, "word", "") or ""))
                    if not toks:
                        continue
                    s_ms = max(0, round(float(sw.start) * 1000))
                    e_ms = max(s_ms + 60, round(float(sw.end) * 1000))
                    if len(toks) == 1:
                        words.append(WordStamp(w=toks[0], start_ms=s_ms, end_ms=e_ms))
                    else:
                        self._append_distributed(words, toks, s_ms, e_ms)
                continue
            toks = _tokenize_line(str(getattr(seg, "text", "") or ""))
            if not toks:
                continue
            s_ms = max(0, round(float(seg.start) * 1000))
            e_ms = max(s_ms + len(toks) * 80, round(float(seg.end) * 1000))
            self._append_distributed(words, toks, s_ms, e_ms)
        detected = lang_arg or (getattr(info, "language", None) or None)
        return words, detected

    @staticmethod
    def _append_distributed(words: list[WordStamp], toks: list[str], start_ms: int, end_ms: int) -> None:
        weights = [max(1, len(tok)) for tok in toks]
        total_w = sum(weights)
        span_ms = max(len(toks) * 60, end_ms - start_ms)
        cursor = start_ms
        for idx, (tok, w) in enumerate(zip(toks, weights, strict=True)):
            w_end = end_ms if idx == len(toks) - 1 else min(end_ms, cursor + max(60, round(span_ms * w / total_w)))
            words.append(WordStamp(w=tok, start_ms=cursor, end_ms=max(cursor + 60, w_end)))
            cursor = w_end

    def _ensure_roformer(self):
        """Load only BS-RoFormer (skipping Whisper + MMS_FA) for fast windowed censorship checks."""
        if self.paused():
            raise GpuBusy(f"vocal models paused by host for another {self.paused_s:.0f}s")
        if self._roformer is not None and self._device is not None:
            return self._roformer, self._roformer_chunk, self._device
        device = pick_device(self.s)
        if device == "cuda" and self._baseline_other_mb is None:
            st_before = gpu_status()
            if st_before is not None:
                self._baseline_other_mb = max(0, st_before.used_mb - own_gpu_mb())
        log.info("loading BS-RoFormer (%s) on %s (windowed censor mode)", ROFORMER_MODEL, device)
        roformer, chunk_size = load_roformer(self.s.models_dir, device)
        base = self.s.models_dir / "roformer"
        if base.is_dir():
            for p in base.rglob("*"):
                if p.is_file() and p.suffix in (".safetensors", ".bin", ".pt", ".ckpt"):
                    _drop_page_cache(str(p))
        self._roformer = roformer
        self._roformer_chunk = chunk_size
        self._device = device
        return roformer, chunk_size, device

    async def analyze(
        self,
        path: Path,
        *,
        lyrics_lines: list[str] | None = None,
        line_starts_ms: list[int] | None = None,
        language: str | None = None,
        watch_words: list[str] | None = None,
        expected_duration_ms: int | None = None,
        censor_windows: list[dict[str, object]] | None = None,
    ) -> VocalResult:
        """Full vocal analysis, or fast windowed BS-RoFormer-only censor scan when `censor_windows` is provided."""
        if self.s.model == "fake":
            return await self._fake_analyze(
                path, lyrics_lines=lyrics_lines, line_starts_ms=line_starts_ms,
                language=language, watch_words=watch_words, expected_duration_ms=expected_duration_ms,
                censor_windows=censor_windows,
            )
        if self.paused():
            raise GpuBusy(f"vocal models paused by host for another {self.paused_s:.0f}s")
        stereo = await decode_stereo(path)
        total_ms = round(stereo.shape[1] * 1000.0 / DEMUCS_SR)
        merged_windows = _merge_censor_windows(censor_windows or [], total_ms) if censor_windows else []
        async with self.lock:
            if self.paused():
                if self.is_loaded:
                    await asyncio.to_thread(self.close)
                    await asyncio.to_thread(reclaim_memory, "1G")
                raise GpuBusy(f"vocal models paused by host for another {self.paused_s:.0f}s")
            now = time.monotonic()
            do_util_check = not self.is_loaded or (now - self._last_util_check >= UTIL_CHECK_INTERVAL_S)
            if do_util_check and self._last_used > 0:
                # Periodic short settle pause so nvidia-smi measures host/game GPU compute cleanly without our own tail.
                since_last = now - self._last_used
                if since_last < UTIL_SETTLE_S:
                    await asyncio.sleep(UTIL_SETTLE_S - since_last)
            try:
                own_mb = own_gpu_mb() + self._ct2_vram_mb if self.is_loaded else own_gpu_mb()
                await asyncio.to_thread(
                    ensure_gpu_idle,
                    self.s,
                    own_vram_mb=own_mb,
                    check_min_free=not self.is_loaded,
                    check_util=do_util_check,
                )
                if do_util_check:
                    self._last_util_check = time.monotonic()
            except GpuBusy:
                if self.is_loaded:
                    log.info("vocal: yielding GPU to another application, unloading models")
                    await asyncio.to_thread(self.close)
                raise
            self._last_used = time.monotonic()

            if merged_windows and censor_windows:
                def run_windowed() -> tuple[float, np.ndarray]:
                    roformer, chunk_size, device = self._ensure_roformer()
                    total_16k = max(1, round(stereo.shape[1] * WHISPER_SR / DEMUCS_SR))
                    vocal_16k = np.zeros(total_16k, dtype=np.float32)
                    mix_chunks: list[np.ndarray] = []
                    voc_chunks: list[np.ndarray] = []
                    for lo_ms, hi_ms in merged_windows:
                        s0 = max(0, int(lo_ms * DEMUCS_SR / 1000))
                        s1 = min(stereo.shape[1], int(hi_ms * DEMUCS_SR / 1000))
                        if s1 - s0 < DEMUCS_SR // 2:
                            continue
                        seg_stereo = stereo[:, s0:s1]
                        seg_voc_44k = separate_vocals_roformer(seg_stereo, roformer, chunk_size, device)
                        mix_chunks.append(seg_stereo.mean(axis=0))
                        voc_chunks.append(seg_voc_44k)
                        seg_voc_16k = _resample_linear(seg_voc_44k, DEMUCS_SR, WHISPER_SR)
                        d0 = max(0, round(s0 * WHISPER_SR / DEMUCS_SR))
                        d1 = min(total_16k, d0 + len(seg_voc_16k))
                        vocal_16k[d0:d1] = seg_voc_16k[: d1 - d0]
                    ratio = (
                        _compute_vocal_ratio(np.concatenate(mix_chunks), np.concatenate(voc_chunks))
                        if mix_chunks
                        else 0.0
                    )
                    self._maybe_periodic_trim()
                    return ratio, vocal_16k

                try:
                    ratio, vocal_16k = await asyncio.to_thread(run_windowed)
                finally:
                    stereo = np.empty((0, 0), dtype=np.float32)
                    self._last_used = time.monotonic()
                self._last_used = time.monotonic()
                hits = await asyncio.to_thread(
                    detect_censor_hits,
                    vocal_16k,
                    WHISPER_SR,
                    [{"words": censor_windows}],
                    set(watch_words or []),
                )
                return VocalResult(
                    vocal_ratio=ratio,
                    language=language,
                    words=[],
                    alignment=AlignmentOut(
                        match_ratio=1.0,
                        suggested_offset_ms=None,
                        offset_iqr_ms=None,
                        aligned_lines=[],
                        censor_hits=hits,
                        forced_aligned=False,
                    ),
                )

            def run_gpu() -> tuple[float, np.ndarray, list[WordStamp], str | None, list[tuple[int, int]] | None, TrimSpan | None]:
                roformer, chunk_size, asr, mms_bundle, device = self._ensure_loaded()
                vocal_44k = separate_vocals_roformer(stereo, roformer, chunk_size, device)
                mix_mono = stereo.mean(axis=0)
                ratio = _compute_vocal_ratio(mix_mono, vocal_44k)
                vocal_16k = _resample_linear(vocal_44k, DEMUCS_SR, WHISPER_SR)
                if ratio < VOCAL_RATIO_INSTRUMENTAL:
                    return ratio, vocal_16k, [], None, None, None
                words, lang = self._transcribe_sync(vocal_16k, asr, language)
                trim: TrimSpan | None = None
                forced_spans: list[tuple[int, int]] | None = None
                if lyrics_lines:
                    trim = detect_trimmed_slice(
                        lyrics_lines, words, vocal_mono=vocal_16k, sr=WHISPER_SR,
                        expected_duration_ms=expected_duration_ms,
                    )
                    active_lines = lyrics_lines[trim.start_idx : trim.end_idx] if trim.trimmed else lyrics_lines
                    cand_starts = (
                        line_starts_ms[trim.start_idx : trim.end_idx]
                        if (line_starts_ms is not None and trim.trimmed)
                        else line_starts_ms
                    )
                    if active_lines and whisper_match_ratio(active_lines, words) >= 0.35:
                        voc_total_ms = round(len(vocal_16k) * 1000.0 / WHISPER_SR)
                        crop_start_ms, crop_end_ms = estimate_mms_window_ms(
                            active_lines,
                            words,
                            existing_line_starts_ms=cand_starts,
                            total_ms=voc_total_ms,
                        )
                        s0 = max(0, min(len(vocal_16k), int(crop_start_ms * WHISPER_SR / 1000)))
                        s1 = max(s0, min(len(vocal_16k), int(crop_end_ms * WHISPER_SR / 1000)))
                        raw_spans = force_align_mms(vocal_16k[s0:s1], active_lines, mms_bundle, device)
                        if raw_spans is not None:
                            shift_ms = round(s0 * 1000.0 / WHISPER_SR)
                            forced_spans = [(st + shift_ms, en + shift_ms) for st, en in raw_spans]
                # Calibrate CTranslate2's cached allocator footprint once after its first real run.
                if device == "cuda" and not self._ct2_calibrated and self._baseline_other_mb is not None:
                    st_now = gpu_status()
                    if st_now is not None:
                        est_ct2 = st_now.used_mb - self._baseline_other_mb - own_gpu_mb()
                        self._ct2_vram_mb = max(self._ct2_vram_mb, min(4500, max(0, est_ct2)))
                        self._ct2_calibrated = True
                self._maybe_periodic_trim()
                return ratio, vocal_16k, words, lang, forced_spans, trim

            try:
                ratio, vocal_16k, words, lang, forced_spans, trim = await asyncio.to_thread(run_gpu)
            finally:
                stereo = np.empty((0, 0), dtype=np.float32)
                self._last_used = time.monotonic()
            self._last_used = time.monotonic()

        active_lines = (
            lyrics_lines[trim.start_idx : trim.end_idx]
            if (lyrics_lines and trim is not None and trim.trimmed)
            else (lyrics_lines or [])
        )
        active_starts = (
            line_starts_ms[trim.start_idx : trim.end_idx]
            if (line_starts_ms is not None and trim is not None and trim.trimmed)
            else line_starts_ms
        )
        alignment = await asyncio.to_thread(
            align_lyrics,
            active_lines,
            words,
            existing_line_starts_ms=active_starts,
            vocal_mono=vocal_16k,
            sr=WHISPER_SR,
            watch_words=set(watch_words or []),
            forced_spans=forced_spans,
            trim=trim,
            expected_duration_ms=expected_duration_ms,
        )
        return VocalResult(vocal_ratio=ratio, language=lang, words=words, alignment=alignment)

    async def _fake_analyze(
        self,
        path: Path,
        *,
        lyrics_lines: list[str] | None,
        line_starts_ms: list[int] | None,
        language: str | None,
        watch_words: list[str] | None,
        expected_duration_ms: int | None = None,
        censor_windows: list[dict[str, object]] | None = None,
    ) -> VocalResult:
        """Deterministic lightweight vocal analysis for unit tests (`EMBEDDER_MODEL=fake`)."""
        stereo = await decode_stereo(path, sr=WHISPER_SR, max_s=10.0)
        mono = stereo.mean(axis=0)
        rms = float(np.sqrt(np.mean(mono.astype(np.float64) ** 2)))
        ratio = round(min(1.0, rms * 2.0), 4)
        if censor_windows:
            hits = detect_censor_hits(mono, WHISPER_SR, [{"words": censor_windows}], set(watch_words or []))
            return VocalResult(
                vocal_ratio=ratio,
                language=language or "en",
                words=[],
                alignment=AlignmentOut(
                    match_ratio=1.0,
                    suggested_offset_ms=None,
                    offset_iqr_ms=None,
                    aligned_lines=[],
                    censor_hits=hits,
                    forced_aligned=False,
                ),
            )
        words: list[WordStamp] = []
        t_ms = 500
        for line in lyrics_lines or ["hello world", "singing test"]:
            for tok in _tokenize_line(line):
                words.append(WordStamp(w=tok, start_ms=t_ms, end_ms=t_ms + 250))
                t_ms += 300
        alignment = align_lyrics(
            lyrics_lines or [],
            words,
            existing_line_starts_ms=line_starts_ms,
            vocal_mono=mono,
            sr=WHISPER_SR,
            watch_words=set(watch_words or []),
            expected_duration_ms=expected_duration_ms,
        )
        return VocalResult(vocal_ratio=ratio, language=language or "en", words=words, alignment=alignment)


async def analyze_bytes(
    engine: VocalEngine,
    raw: bytes,
    meta_b64: str,
) -> VocalResult:
    """Analyze uploaded temporary audio bytes (for candidate verification) inside an auto-cleaned TemporaryDirectory."""
    if not raw or len(raw) > 150 * 1024 * 1024:
        raise AudioError("invalid audio payload size")
    meta: dict[str, object] = {}
    if meta_b64:
        try:
            parsed = json.loads(base64.b64decode(meta_b64.encode("ascii")).decode("utf-8"))
            if isinstance(parsed, dict):
                meta = parsed
        except (ValueError, UnicodeDecodeError) as exc:
            raise AudioError("invalid vocal metadata header") from exc
    suffix = str(meta.get("suffix") or ".audio")
    if not re.fullmatch(r"\.[a-z0-9]{1,8}", suffix.lower()):
        suffix = ".audio"
    raw_lyrics = meta.get("lyrics_lines")
    lyrics_lines = [str(x) for x in raw_lyrics] if isinstance(raw_lyrics, list) else []
    raw_starts = meta.get("line_starts_ms")
    line_starts = [int(x) for x in raw_starts] if isinstance(raw_starts, list) else None
    language = str(meta.get("language")) if meta.get("language") else None
    raw_watch = meta.get("watch_words")
    watch_words = [str(x) for x in raw_watch] if isinstance(raw_watch, list) else []
    raw_exp = meta.get("expected_duration_ms")
    expected_duration_ms = int(raw_exp) if isinstance(raw_exp, (int, float)) and raw_exp > 0 else None
    with tempfile.TemporaryDirectory(prefix="vocal-cand-") as tmp:
        audio_path = Path(tmp) / f"candidate{suffix}"
        await asyncio.to_thread(audio_path.write_bytes, raw)
        return await engine.analyze(
            audio_path,
            lyrics_lines=lyrics_lines,
            line_starts_ms=line_starts,
            language=language,
            watch_words=watch_words,
            expected_duration_ms=expected_duration_ms,
        )
