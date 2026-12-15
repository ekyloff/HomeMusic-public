"""SOTA GPU vocal models for `embedder.vocal`:
1. `BS-RoFormer` (`roformer-model-bs-roformer-vocals-revive-v3e-by-unwa`) — batched fp16 vocal stem separation (~13 dB SDR).
2. `MMS_FA` (`torchaudio.pipelines.MMS_FA`) — Meta Massively Multilingual Speech forced aligner (1100+ languages,
   ±20–50 ms phoneme-level word timestamps for karaoke and audio censorship detection).
"""

from __future__ import annotations

import contextlib
import importlib
import logging
import re
from pathlib import Path

import numpy as np

from .models import cuda_supports_fp16

log = logging.getLogger("embedder.vocal.models")

ROFORMER_SR = 44100
ROFORMER_MODEL = "roformer-model-bs-roformer-vocals-revive-v3e-by-unwa"
ROFORMER_BATCH_CUDA = 2
ROFORMER_OVERLAP = 2

MMS_REPO = "MahmoudAshraf/mms-300m-1130-forced-aligner"
MMS_SR = 16000
MMS_CHUNK_S = 60

_WORD_RE = re.compile(r"[\w']+", re.UNICODE)
_MMS_KEEP_RE = re.compile(r"[^a-z']+")


def mms_romanize(word: str) -> str:
    """Transliterate any script (Cyrillic, CJK, Greek, accented Latin…) into MMS_FA's lowercase `[a-z']` alphabet."""
    anyascii = importlib.import_module("anyascii")
    raw = str(anyascii.anyascii(word)).lower()
    cleaned = _MMS_KEEP_RE.sub("", raw).strip("'")
    return cleaned or "*"


def load_roformer(models_dir: Path, device: str):
    """Load BS-RoFormer Revive V3e vocal separator (downloads sha256-verified checkpoint into `models_dir/roformer`)."""
    torch = importlib.import_module("torch")
    bs_dl = importlib.import_module("bs_roformer.download")
    bs_inf = importlib.import_module("bs_roformer.inference")
    bs_utils = importlib.import_module("bs_roformer.utils")
    ml_col = importlib.import_module("ml_collections")
    yaml_mod = importlib.import_module("yaml")

    roformer_dir = models_dir / "roformer"
    roformer_dir.mkdir(parents=True, exist_ok=True)
    ckpt_path, cfg_path = bs_dl.ensure_model_assets(ROFORMER_MODEL, models_dir=roformer_dir)
    with open(cfg_path, encoding="utf-8") as fh:
        cfg = ml_col.ConfigDict(yaml_mod.load(fh, Loader=bs_inf.SafeLoaderWithTuple))
    model = bs_utils.get_model_from_config("bs_roformer", cfg)
    state = torch.load(ckpt_path, map_location="cpu", weights_only=True)
    if isinstance(state, dict) and "state_dict" in state:
        state = state["state_dict"]
    model.load_state_dict(state)
    # bs_roformer disables FlashAttention on everything except A100 (sm_80); re-enable SDPA FlashAttention on Ampere+/Ada/Blackwell.
    if device == "cuda" and torch.cuda.get_device_properties(torch.device("cuda")).major >= 8:
        attend_mod = importlib.import_module("bs_roformer.attend")
        flash_cfg = attend_mod.FlashAttentionConfig(True, True, True)
        for mod in model.modules():
            if hasattr(mod, "cuda_config") and getattr(mod, "flash", False):
                mod.cuda_config = flash_cfg
    model = model.to(device).eval()

    chunk_size = int(
        getattr(getattr(cfg, "inference", None), "chunk_size", None)
        or getattr(getattr(cfg, "audio", None), "chunk_size", None)
        or 352800
    )
    return model, chunk_size


def separate_vocals_roformer(stereo: np.ndarray, model, chunk_size: int, device: str) -> np.ndarray:
    """Batched BS-RoFormer vocal separation with reflect border padding, linear crossfade, and CUDA fp16 autocast."""
    torch = importlib.import_module("torch")

    use_fp16 = device == "cuda" and cuda_supports_fp16()
    orig_n = stereo.shape[1]
    fade_size = max(1, chunk_size // 10)
    # On Pascal (no Tensor Cores / fp32), overlap=1 (~10% crossfade) halves BS-RoFormer windows (~2x speedup).
    step = max(1, chunk_size // ROFORMER_OVERLAP) if (use_fp16 or device != "cuda") else max(1, chunk_size - fade_size)
    border = chunk_size - step

    if orig_n > 2 * border and border > 0:
        padded_mix = np.pad(stereo, ((0, 0), (border, border)), mode="reflect")
    else:
        border = 0
        padded_mix = stereo

    total_n = padded_mix.shape[1]
    out = np.zeros(total_n, dtype=np.float32)
    weight = np.zeros(total_n, dtype=np.float32)

    base_win = np.ones(chunk_size, dtype=np.float32)
    fade_in = np.linspace(0.0, 1.0, fade_size, dtype=np.float32)
    base_win[:fade_size] *= fade_in
    base_win[-fade_size:] *= fade_in[::-1]

    windows: list[tuple[int, int, np.ndarray]] = []
    pos = 0
    while pos < total_n:
        seg = padded_mix[:, pos : pos + chunk_size]
        seg_len = seg.shape[1]
        if seg_len < chunk_size:
            pad_len = chunk_size - seg_len
            if seg_len > chunk_size // 2 + 1:
                chunk_arr = np.pad(seg, ((0, 0), (0, pad_len)), mode="reflect")
            else:
                chunk_arr = np.pad(seg, ((0, 0), (0, pad_len)), mode="constant")
        else:
            chunk_arr = seg
        windows.append((pos, seg_len, chunk_arr.astype(np.float32, copy=False)))
        pos += step

    batch_size = (ROFORMER_BATCH_CUDA if use_fp16 else 1) if device == "cuda" else 1
    amp_ctx = (
        torch.autocast(device_type="cuda", dtype=torch.float16)
        if use_fp16
        else contextlib.nullcontext()
    )
    with torch.inference_mode():
        for i in range(0, len(windows), batch_size):
            batch = windows[i : i + batch_size]
            arr = np.stack([w[2] for w in batch], axis=0)
            x = torch.from_numpy(arr).to(device, non_blocking=(device == "cuda"))
            with amp_ctx:
                pred = model(x)
            if pred.ndim == 4:
                pred = pred[:, 0, :, :]
            vocals_batch = pred.float().mean(dim=1).cpu().numpy()
            for (w_pos, seg_len, _), voc_full in zip(batch, vocals_batch, strict=True):
                win = base_win.copy()
                if w_pos == 0:
                    win[:fade_size] = 1.0
                if w_pos + chunk_size >= total_n:
                    win[-fade_size:] = 1.0
                w_slice = win[:seg_len]
                out[w_pos : w_pos + seg_len] += voc_full[:seg_len] * w_slice
                weight[w_pos : w_pos + seg_len] += w_slice

    mono = out / np.maximum(weight, 1e-6)
    if border > 0:
        mono = mono[border : border + orig_n]
    if device == "cuda":
        # BS-RoFormer leaves ~4.6 GB of cached intermediate buffers in PyTorch's allocator; release them before Whisper.
        torch.cuda.empty_cache()
    return mono[:orig_n]


def load_mms_fa(models_dir: Path, device: str):
    """Load Meta MMS-300M forced alignment model (`Wav2Vec2ForCTC`, 1130 languages) from Hugging Face + torchaudio CTC aligner."""
    torch = importlib.import_module("torch")
    transformers = importlib.import_module("transformers")
    ta_pipes = importlib.import_module("torchaudio.pipelines")

    use_fp16 = device == "cuda" and cuda_supports_fp16()
    dtype = torch.float16 if use_fp16 else torch.float32
    cache_dir = str(models_dir / "hf")
    model = transformers.AutoModelForCTC.from_pretrained(
        MMS_REPO,
        cache_dir=cache_dir,
        dtype=dtype,
        low_cpu_mem_usage=True,
    ).to(device).eval()
    tokenizer = transformers.AutoTokenizer.from_pretrained(MMS_REPO, cache_dir=cache_dir)
    vocab: dict[str, int] = dict(tokenizer.get_vocab())
    aligner = ta_pipes.MMS_FA.get_aligner()
    return model, vocab, aligner


def force_align_mms(
    vocal_16k: np.ndarray,
    lyrics_lines: list[str],
    mms_bundle,
    device: str,
) -> list[tuple[int, int]] | None:
    """Phoneme-level forced alignment of known `lyrics_lines` onto `vocal_16k` using Meta `MMS-300M` CTC aligner.

    Returns `[(start_ms, end_ms), ...]` 1-to-1 with flattened `_tokenize_line` words across `lyrics_lines`,
    or `None` when alignment cannot be computed cleanly (caller falls back to Whisper timestamps).
    """
    if len(vocal_16k) < MMS_SR or not lyrics_lines:
        return None
    flat_toks = [m.group(0) for line in lyrics_lines for m in _WORD_RE.finditer(line)]
    if not flat_toks:
        return None

    torch = importlib.import_module("torch")
    mms_model, vocab, aligner = mms_bundle
    mms_words = ["*", *(mms_romanize(tok) for tok in flat_toks), "*"]

    chunk_samples = MMS_CHUNK_S * MMS_SR
    emissions: list[object] = []
    use_fp16 = device == "cuda" and cuda_supports_fp16()
    amp_ctx = (
        torch.autocast(device_type="cuda", dtype=torch.float16)
        if use_fp16
        else contextlib.nullcontext()
    )
    with torch.inference_mode():
        for pos in range(0, len(vocal_16k), chunk_samples):
            seg = vocal_16k[pos : pos + chunk_samples]
            if len(seg) < 400:
                continue
            seg_norm = (seg - float(seg.mean())) / (float(seg.std()) + 1e-7)
            wav = torch.from_numpy(seg_norm.astype(np.float32, copy=False)).unsqueeze(0).to(
                device, non_blocking=(device == "cuda"),
            )
            with amp_ctx:
                logits = mms_model(wav).logits
            emissions.append(torch.log_softmax(logits[0].float(), dim=-1).cpu())
    if device == "cuda":
        torch.cuda.empty_cache()

    if not emissions:
        return None
    emission = torch.cat(emissions, dim=0)
    star_id = emission.shape[-1]
    star_col = torch.zeros((emission.shape[0], 1), dtype=emission.dtype)
    emission = torch.cat([emission, star_col], dim=-1)

    tokens = [
        [star_id] if w == "*" else [vocab.get(ch, star_id) for ch in w]
        for w in mms_words
    ]
    total_chars = sum(len(ts) for ts in tokens)
    if total_chars >= emission.shape[0] - 4:
        return None

    try:
        spans = aligner(emission, tokens)
    except (RuntimeError, ValueError) as exc:
        log.debug("MMS_FA alignment fallback: %s", exc)
        return None

    word_spans = spans[1:-1]
    if len(word_spans) != len(flat_toks):
        return None

    frame_ms = (len(vocal_16k) / MMS_SR) * 1000.0 / max(1, emission.shape[0])
    out: list[tuple[int, int]] = []
    for ws in word_spans:
        if not ws:
            prev_end = out[-1][1] if out else 0
            out.append((prev_end, prev_end + 120))
            continue
        start_ms = max(0, round(float(ws[0].start) * frame_ms))
        end_ms = max(start_ms + 60, round(float(ws[-1].end) * frame_ms))
        out.append((start_ms, end_ms))
    return out
