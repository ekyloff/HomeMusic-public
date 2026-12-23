"""HTTP API of the embedder. Reachable only inside the compose network."""

import asyncio
import contextlib
import hmac
import logging
import os
from collections.abc import Callable
from contextlib import asynccontextmanager
from typing import Annotated, Literal
from urllib.parse import urlparse

import httpx
import numpy as np
from fastapi import Depends, FastAPI, Header, HTTPException, Request
from pydantic import BaseModel, Field, model_validator

from .audio import AudioError, decode, library_path
from .config import Settings
from .db import Store
from .features import extract_features
from .geometry import MAX_DIM, Geometry, facet_cosines, facets, fit_axes, nearest, project
from .geometry import similarity as similarity_v2
from .memory import cgroup_stats, reclaim_memory
from .models import Model, gpu_status, load_model
from .search import Index, _center, score
from .vocal import VocalEngine, analyze_bytes
from .worker import Engine, Worker

logging.basicConfig(level=os.environ.get("LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(name)s: %(message)s")

MAX_ITEMS = 5000


class EmbedItem(BaseModel):
    key: str = Field(min_length=1, max_length=300)
    url: str | None = None
    path: str | None = None

    @model_validator(mode="after")
    def _one_source(self):
        if bool(self.url) == bool(self.path):
            raise ValueError("give exactly one of url, path")
        return self


class EmbedIn(BaseModel):
    items: list[EmbedItem] = Field(max_length=MAX_ITEMS)
    # embed again even if a vector from the same source exists
    force: bool = False


class Rejected(BaseModel):
    key: str
    error: str


class EmbedOut(BaseModel):
    queued: int
    known: int
    rejected: list[Rejected]


class ItemOut(BaseModel):
    key: str
    status: str
    error: str | None
    attempts: int
    has_vector: bool
    seconds: float | None
    updated_at: float


class Weighted(BaseModel):
    key: str
    weight: float


class SimilarityIn(BaseModel):
    candidates: list[str] = Field(max_length=MAX_ITEMS)
    profile: list[Weighted] = Field(max_length=MAX_ITEMS)
    top: int = Field(3, ge=0, le=50)


class NearOut(BaseModel):
    key: str
    sim: float


class ScoredOut(BaseModel):
    key: str
    pos: float | None
    neg: float | None
    score: float
    nearest: list[NearOut]
    nearest_neg: NearOut | None


class SimilarityOut(BaseModel):
    model: str
    results: list[ScoredOut]
    missing: list[str]


class TextIn(BaseModel):
    text: str = Field(min_length=1, max_length=500)
    limit: int = Field(20, ge=1, le=500)
    prefix: str | None = None
    keys: list[str] | None = Field(None, max_length=MAX_ITEMS * 10)


class TextOut(BaseModel):
    model: str
    results: list[NearOut]


class ClassifyLabel(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    prompts: list[str] = Field(min_length=1, max_length=10)


class ClassifyIn(BaseModel):
    keys: list[str] = Field(max_length=MAX_ITEMS)
    labels: list[ClassifyLabel] = Field(min_length=1, max_length=32)


class ClassifyOut(BaseModel):
    model: str
    scores: dict[str, dict[str, float]]
    zscores: dict[str, dict[str, float]]
    missing: list[str]


class FeatureItem(BaseModel):
    key: str = Field(min_length=1, max_length=300)
    path: str = Field(min_length=1, max_length=1024)


class FeaturesIn(BaseModel):
    items: list[FeatureItem] = Field(max_length=100)


class FeatureOut(BaseModel):
    bpm: int | None = None
    musical_key: str | None = None


class FeaturesOut(BaseModel):
    results: dict[str, FeatureOut]
    failed: list[str]


class VocalAnalyzeIn(BaseModel):
    path: str = Field(min_length=1, max_length=1024)
    lyrics_lines: list[str] = Field(default_factory=list, max_length=1000)
    line_starts_ms: list[int] | None = None
    language: str | None = Field(default=None, max_length=16)
    watch_words: list[str] = Field(default_factory=list, max_length=500)
    expected_duration_ms: int | None = Field(default=None, ge=0)
    censor_windows: list[dict[str, object]] | None = Field(default=None, max_length=500)


class WordStampOut(BaseModel):
    w: str
    start_ms: int
    end_ms: int


class CensorHitOut(BaseModel):
    at_ms: int
    end_ms: int
    word: str
    kind: str
    confidence: float


class VocalAnalyzeOut(BaseModel):
    vocal_ratio: float
    language: str | None = None
    words: list[WordStampOut]
    match_ratio: float | None = None
    suggested_offset_ms: int | None = None
    offset_iqr_ms: int | None = None
    forced_aligned: bool = False
    trimmed: bool = False
    total_lines: int = 0
    kept_lines: int = 0
    trimmed_start_lines: int = 0
    trimmed_end_lines: int = 0
    aligned_lines: list[dict[str, object]]
    censor_hits: list[CensorHitOut]


def _vocal_out(res) -> VocalAnalyzeOut:
    return VocalAnalyzeOut(
        vocal_ratio=res.vocal_ratio,
        language=res.language,
        words=[WordStampOut(w=w.w, start_ms=w.start_ms, end_ms=w.end_ms) for w in res.words],
        match_ratio=res.alignment.match_ratio,
        suggested_offset_ms=res.alignment.suggested_offset_ms,
        offset_iqr_ms=res.alignment.offset_iqr_ms,
        forced_aligned=res.alignment.forced_aligned,
        trimmed=res.alignment.trimmed,
        total_lines=res.alignment.total_lines,
        kept_lines=res.alignment.kept_lines,
        trimmed_start_lines=res.alignment.trimmed_start_lines,
        trimmed_end_lines=res.alignment.trimmed_end_lines,
        aligned_lines=res.alignment.aligned_lines,
        censor_hits=[
            CensorHitOut(at_ms=h.at_ms, end_ms=h.end_ms, word=h.word, kind=h.kind, confidence=h.confidence)
            for h in res.alignment.censor_hits
        ],
    )


class VectorsIn(BaseModel):
    keys: list[str] = Field(max_length=MAX_ITEMS)


class VectorsOut(BaseModel):
    model: str
    dim: int | None
    vectors: dict[str, list[float]]
    missing: list[str]


KeyV2 = Annotated[str, Field(min_length=1, max_length=300)]
Coordinate = Annotated[float, Field(ge=-1, le=1, allow_inf_nan=False)]


class PositiveV2(BaseModel):
    key: KeyV2
    weight: float = Field(ge=1, le=1_000_000, allow_inf_nan=False)


class ProfileInV2(BaseModel):
    positives: list[PositiveV2] = Field(max_length=MAX_ITEMS)
    negatives: list[KeyV2] = Field(default_factory=list, max_length=MAX_ITEMS)


class FacetV2(BaseModel):
    id: KeyV2
    weight: float = Field(gt=0, le=1, allow_inf_nan=False)
    members: list[KeyV2] = Field(max_length=MAX_ITEMS)
    center: list[Coordinate] = Field(min_length=1, max_length=MAX_DIM)


class SpaceOutV2(BaseModel):
    model: str
    space_id: str
    dim: int | None


class DiagnosticsV2(BaseModel):
    available: int
    zero_residual: list[str]
    invalid: list[str]


class ProfileOutV2(SpaceOutV2):
    facets: list[FacetV2]
    negatives: list[str]
    missing: list[str]
    diagnostics: DiagnosticsV2


class SimilarityInV2(BaseModel):
    space_id: str = Field(min_length=1, max_length=100)
    candidates: list[KeyV2] = Field(max_length=MAX_ITEMS)
    facets: list[FacetV2] = Field(max_length=5)
    negatives: list[KeyV2] = Field(default_factory=list, max_length=MAX_ITEMS)


class ScoredV2(BaseModel):
    key: str
    pos: float
    neg: float
    score: float


class SimilarityOutV2(SpaceOutV2):
    results: list[ScoredV2]
    missing: list[str]
    diagnostics: DiagnosticsV2


class NearestInV2(BaseModel):
    space_id: str = Field(min_length=1, max_length=100)
    facets: list[FacetV2] = Field(max_length=5)
    negatives: list[KeyV2] = Field(default_factory=list, max_length=MAX_ITEMS)
    limit: int = Field(default=60, ge=1, le=500)
    prefix: str | None = Field(default="nd:", max_length=32)
    exclude: list[KeyV2] = Field(default_factory=list, max_length=MAX_ITEMS)


class NearestOutV2(SpaceOutV2):
    results: list[ScoredV2]
    diagnostics: DiagnosticsV2


class ShadowWeighted(BaseModel):
    key: KeyV2
    weight: float = Field(ge=-1_000_000, le=1_000_000, allow_inf_nan=False)


class ShadowInV2(BaseModel):
    candidates: list[KeyV2] = Field(max_length=500)
    include_vectors: bool = False
    baseline: list[ShadowWeighted] = Field(max_length=MAX_ITEMS)
    positives: list[PositiveV2] = Field(max_length=MAX_ITEMS)
    negatives: list[KeyV2] = Field(default_factory=list, max_length=MAX_ITEMS)


class ShadowOutV2(SpaceOutV2):
    v1: dict[str, float]
    v2: dict[str, float]
    missing_v1: list[str]
    missing_v2: list[str]
    missing_baseline: list[str]
    missing_positive: list[str]
    missing_negative: list[str]
    raw_vectors: dict[str, list[float]] | None = None
    centered_vectors: dict[str, list[float]] | None = None


class VectorsInV2(BaseModel):
    space_id: str = Field(min_length=1, max_length=100)
    keys: list[KeyV2] = Field(max_length=MAX_ITEMS)


class VectorsOutV2(SpaceOutV2):
    vectors: dict[str, list[float]]
    missing: list[str]
    diagnostics: DiagnosticsV2


class ProjectFacetV2(BaseModel):
    id: KeyV2
    center: list[Coordinate] = Field(min_length=1, max_length=MAX_DIM)


class ProjectInV2(BaseModel):
    space_id: str = Field(min_length=1, max_length=100)
    keys: list[KeyV2] = Field(max_length=MAX_ITEMS)
    facets: list[ProjectFacetV2] = Field(default_factory=list, max_length=5)
    basis: Literal["global", "keys"] = "global"
    fit_keys: list[KeyV2] = Field(default_factory=list, max_length=MAX_ITEMS)

    @model_validator(mode="after")
    def _fit_keys(self):
        if self.basis == "keys" and not self.fit_keys:
            raise ValueError("basis=keys needs fit_keys")
        return self


class ProjectOutV2(SpaceOutV2):
    basis: str
    explained: list[float]
    points: dict[str, list[float]]
    facets: dict[str, list[float]]
    facet_cos: dict[str, list[float]]
    missing: list[str]
    diagnostics: DiagnosticsV2


def model_name(settings: Settings) -> str:
    return "fake" if settings.model == "fake" else settings.model_repo


def create_app(settings: Settings | None = None, factory: Callable[[Settings], Model] = load_model) -> FastAPI:
    settings = settings or Settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        store = Store(settings.db_path)
        if n := store.recover():
            logging.getLogger("embedder").info("%d items back in the queue after a restart", n)
        vocal = VocalEngine(settings)
        engine = Engine(settings, factory, name=model_name(settings), before_load=vocal.unload)
        client = httpx.AsyncClient(timeout=settings.download_timeout_s, follow_redirects=True)
        # the sample rate is the model's; known without loading it
        sr = 8000 if settings.model == "fake" else 24000
        worker = Worker(
            settings, store, engine, client, sr, on_idle=vocal.maybe_unload, defer_while=vocal.active_or_warm,
        )
        app.state.store, app.state.engine, app.state.worker, app.state.index = store, engine, worker, Index()
        app.state.geometry = Geometry()
        app.state.text_cache = {}
        app.state.vocal = vocal
        task = None if settings.disable_worker else asyncio.create_task(worker.run())
        try:
            yield
        finally:
            if task:
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task
            await client.aclose()
            app.state.vocal.close()
            if engine.model:
                engine.model.close()
            app.state.geometry.clear()
            store.close()

    app = FastAPI(title="HomeMusic embedder", lifespan=lifespan)

    def auth(authorization: Annotated[str | None, Header()] = None) -> None:
        if settings.token and not hmac.compare_digest(authorization or "", f"Bearer {settings.token}"):
            raise HTTPException(401, "bad token")

    def state():
        return app.state

    @app.get("/healthz")
    async def healthz(st=Depends(state)):
        e: Engine = st.engine
        w: Worker = st.worker
        v: VocalEngine = st.vocal
        gpu = await asyncio.to_thread(gpu_status) if settings.model != "fake" else None
        return {
            "status": "ok",
            "model": e.name,
            # idle — not in memory (loaded on the next job), loading, ready, error
            "state": e.state,
            "loaded": e.model is not None,
            "engine_busy": e.busy.locked(),
            "vocal_loaded": v.is_loaded,
            "vocal_busy": v.lock.locked(),
            "paused_s": round(max(v.paused_s, e.paused_s), 1),
            "device": e.model.device if e.model else None,
            "dim": e.model.dim if e.model else None,
            "error": e.error,
            "queue": st.store.counts(),
            "songs_per_s": round(w.stats.last_rate, 2) if w.stats.last_rate else None,
            "gpu": (
                {"used_mb": gpu.used_mb, "free_mb": gpu.free_mb, "util_pct": gpu.util_pct}
                if gpu is not None
                else None
            ),
        }

    async def _release_models(st) -> None:
        """Free VRAM and RAM for the host guard or GPU arbiter: vocal + MuQ-MuLan, then heap trim + page cache."""
        try:
            await st.vocal.unload()
            await st.engine.unload()
        except Exception:  # a failed release must not break the guard's call
            logging.getLogger("embedder").exception("admin unload failed")
        finally:
            await asyncio.to_thread(reclaim_memory, "2G")

    @app.get("/admin/memory", dependencies=[Depends(auth)])
    async def admin_memory(st=Depends(state)):
        """What this container holds right now: Windows sees all of it as `vmmem` under WSL2."""
        return {
            "cgroup": cgroup_stats(),
            "vocal_loaded": st.vocal.is_loaded,
            "vocal_busy": st.vocal.lock.locked(),
            "vocal_paused_s": round(st.vocal.paused_s, 1),
            "engine_loaded": st.engine.model is not None,
            "engine_busy": st.engine.busy.locked(),
            "engine_state": st.engine.state,
            "engine_paused_s": round(st.engine.paused_s, 1),
        }

    @app.post("/admin/unload", dependencies=[Depends(auth)])
    async def admin_unload(st=Depends(state), pause_s: float = 120.0, wait: float = 0.0):
        """Optionally hold model loading for `pause_s` seconds and free what is loaded now (`wait` — seconds to wait).

        `pause_s=0` performs a one-shot unload without setting a host pause (used by the hub GPU arbiter before
        loading Ollama). Heartbeat calls when already unloaded only extend the pause deadline at near-zero cost.
        """
        loaded = {
            "vocal_loaded": st.vocal.is_loaded,
            "vocal_busy": st.vocal.lock.locked(),
            "engine_loaded": st.engine.model is not None,
            "engine_busy": st.engine.busy.locked(),
        }
        if pause_s > 0:
            st.vocal.pause(pause_s)
            st.engine.pause(pause_s)
        need_release = (
            loaded["vocal_loaded"]
            or loaded["vocal_busy"]
            or loaded["engine_loaded"]
            or loaded["engine_busy"]
            or wait > 0
        )
        released = True
        if need_release:
            prev = getattr(st, "last_release", None)
            task = prev if (prev is not None and not prev.done()) else asyncio.create_task(_release_models(st))
            st.last_release = task  # keep a reference: a task nobody holds may be collected mid-flight
            if wait > 0:
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(asyncio.shield(task), timeout=wait)
            released = task.done()
        return {
            **loaded,
            "paused_s": round(max(st.vocal.paused_s, st.engine.paused_s), 1),
            "released": released,
            **cgroup_stats(),
        }

    @app.post("/admin/resume", dependencies=[Depends(auth)])
    async def admin_resume(st=Depends(state)):
        """The PC is idle again: let the next job load models without waiting out `pause_s`."""
        st.vocal.resume()
        st.engine.resume()
        st.worker.wake.set()
        return {"paused_s": 0.0, **cgroup_stats()}

    @app.post("/embed", response_model=EmbedOut, dependencies=[Depends(auth)])
    async def embed(body: EmbedIn, st=Depends(state)):
        ok, rejected = [], []
        for it in body.items:
            if it.path:
                try:
                    library_path(settings.music_root, it.path)
                except AudioError as e:
                    rejected.append(Rejected(key=it.key, error=str(e)))
                    continue
                ok.append((it.key, "path", it.path))
            elif urlparse(it.url).scheme not in ("http", "https"):
                rejected.append(Rejected(key=it.key, error="url must be http(s)"))
            else:
                ok.append((it.key, "url", it.url))
        queued, known = st.store.enqueue(ok, force=body.force, model=st.engine.name)
        if queued:
            st.worker.wake.set()
        return EmbedOut(queued=queued, known=known, rejected=rejected)

    @app.get("/embed/{key:path}", response_model=ItemOut, dependencies=[Depends(auth)])
    async def embed_status(key: str, st=Depends(state)):
        it = st.store.get(key)
        if not it:
            raise HTTPException(404, "unknown key")
        return ItemOut(
            key=it.key, status=it.status, error=it.error, attempts=it.attempts,
            has_vector=it.status == "done" and it.model == st.engine.name, seconds=it.seconds,
            updated_at=it.updated_at,
        )

    @app.post("/similarity", response_model=SimilarityOut, dependencies=[Depends(auth)])
    async def similarity(body: SimilarityIn, st=Depends(state)):
        name = st.engine.name
        wanted = list(dict.fromkeys([*body.candidates, *(p.key for p in body.profile)]))
        vecs = st.store.vectors(wanted, name)
        weights: dict[str, float] = {}
        for p in body.profile:  # a key given twice: weights add up
            weights[p.key] = weights.get(p.key, 0.0) + p.weight
        profile = {k: (vecs[k], w) for k, w in weights.items() if k in vecs and w != 0}
        cands = {k: vecs[k] for k in dict.fromkeys(body.candidates) if k in vecs}
        results = await asyncio.to_thread(score, cands, profile, top=body.top)
        return SimilarityOut(
            model=name,
            results=[
                ScoredOut(
                    key=r.key, pos=r.pos, neg=r.neg, score=r.score,
                    nearest=[NearOut(key=n.key, sim=n.sim) for n in r.nearest],
                    nearest_neg=NearOut(key=r.nearest_neg.key, sim=r.nearest_neg.sim) if r.nearest_neg else None,
                )
                for r in results
            ],
            missing=[k for k in wanted if k not in vecs],
        )

    @app.post("/text", response_model=TextOut, dependencies=[Depends(auth)])
    async def text(body: TextIn, st=Depends(state)):
        e: Engine = st.engine
        try:
            q = (await e.run(lambda m, t: m.embed_text(t), [body.text]))[0]
        except Exception as ex:
            raise HTTPException(503, f"model unavailable: {e.error or ex}") from ex
        index: Index = st.index
        await asyncio.to_thread(index.refresh, st.store, e.name)
        found = index.nearest(
            np.asarray(q, np.float32), limit=body.limit, prefix=body.prefix,
            keys=set(body.keys) if body.keys is not None else None,
        )
        return TextOut(model=e.name, results=[NearOut(key=n.key, sim=n.sim) for n in found])

    @app.post("/classify", response_model=ClassifyOut, dependencies=[Depends(auth)])
    async def classify(body: ClassifyIn, st=Depends(state)):
        e: Engine = st.engine
        name = e.name
        cache: dict[tuple[str, str], np.ndarray] = st.text_cache
        needed: list[str] = []
        for label in body.labels:
            for prompt in label.prompts:
                if (name, prompt) not in cache and prompt not in needed:
                    needed.append(prompt)
        if needed:
            try:
                vecs = await e.run(lambda m, ts: m.embed_text(ts), needed)
            except (RuntimeError, ValueError, OSError) as ex:
                raise HTTPException(503, f"model unavailable: {e.error or ex}") from ex
            for prompt, vec in zip(needed, vecs, strict=True):
                cache[(name, prompt)] = np.asarray(vec, dtype=np.float32)

        label_ids: list[str] = []
        centers: list[np.ndarray] = []
        for label in body.labels:
            stacked = np.stack([cache[(name, p)] for p in label.prompts])
            mean = stacked.mean(axis=0)
            norm = float(np.linalg.norm(mean))
            centers.append((mean / max(norm, 1e-12)).astype(np.float32))
            label_ids.append(label.id)
        L = np.stack(centers)  # (K, D)

        wanted = list(dict.fromkeys(body.keys))
        stored = st.store.vectors(wanted, name)
        present_keys = [k for k in wanted if k in stored]
        missing = [k for k in wanted if k not in stored]
        if not present_keys:
            return ClassifyOut(model=name, scores={}, zscores={}, missing=missing)

        index: Index = st.index
        await asyncio.to_thread(index.refresh, st.store, name)

        def compute():
            V = np.stack([stored[k] for k in present_keys]).astype(np.float32)  # (M, D)
            raw = V @ L.T  # (M, K)
            ref = index.matrix @ L.T if index.matrix is not None and len(index.matrix) >= 20 else raw
            mu = ref.mean(axis=0)
            sigma = np.maximum(ref.std(axis=0), 1e-6)
            zs = (raw - mu) / sigma
            scores_out = {
                k: {lid: round(float(raw[i, j]), 4) for j, lid in enumerate(label_ids)}
                for i, k in enumerate(present_keys)
            }
            z_out = {
                k: {lid: round(float(zs[i, j]), 4) for j, lid in enumerate(label_ids)}
                for i, k in enumerate(present_keys)
            }
            return scores_out, z_out

        scores_out, z_out = await asyncio.to_thread(compute)
        return ClassifyOut(model=name, scores=scores_out, zscores=z_out, missing=missing)

    @app.post("/features", response_model=FeaturesOut, dependencies=[Depends(auth)])
    async def features(body: FeaturesIn):
        results: dict[str, FeatureOut] = {}
        failed: list[str] = []
        for item in body.items:
            try:
                full = library_path(settings.music_root, item.path)
                wav = await decode(full, sr=22050, clip_s=60.0)
                bpm, key = await asyncio.to_thread(extract_features, wav, sr=22050)
                results[item.key] = FeatureOut(bpm=bpm, musical_key=key)
            except (AudioError, OSError, ValueError):
                failed.append(item.key)
        return FeaturesOut(results=results, failed=failed)

    @app.post("/vocal/analyze", response_model=VocalAnalyzeOut, dependencies=[Depends(auth)])
    async def vocal_analyze(body: VocalAnalyzeIn, st=Depends(state)):
        try:
            full = library_path(settings.music_root, body.path)
        except AudioError as exc:
            raise HTTPException(400, str(exc)) from exc
        if not await asyncio.to_thread(full.is_file):
            raise HTTPException(404, "audio file not found")
        vocal: VocalEngine = st.vocal
        # Keep MuQ-MuLan and HDEMUCS+Whisper mutually exclusive in host RAM/VRAM to stay well inside mem_limit.
        if settings.model != "fake":
            await st.engine.unload()
        try:
            res = await vocal.analyze(
                full,
                lyrics_lines=body.lyrics_lines,
                line_starts_ms=body.line_starts_ms,
                language=body.language,
                watch_words=body.watch_words,
                expected_duration_ms=body.expected_duration_ms,
                censor_windows=body.censor_windows,
            )
        except (AudioError, RuntimeError, ValueError, OSError) as exc:
            raise HTTPException(503, f"vocal analysis unavailable: {exc}") from exc
        return _vocal_out(res)

    @app.post("/vocal/analyze-bytes", response_model=VocalAnalyzeOut, dependencies=[Depends(auth)])
    async def vocal_analyze_bytes(request: Request, x_vocal_meta: str = Header(default=""), st=Depends(state)):
        if settings.model != "fake":
            await st.engine.unload()
        try:
            res = await analyze_bytes(st.vocal, await request.body(), x_vocal_meta)
        except (AudioError, RuntimeError, ValueError, OSError) as exc:
            raise HTTPException(503, f"vocal analysis unavailable: {exc}") from exc
        return _vocal_out(res)

    @app.post("/vectors", response_model=VectorsOut, dependencies=[Depends(auth)])
    async def vectors(body: VectorsIn, st=Depends(state)):
        vecs = st.store.vectors(list(dict.fromkeys(body.keys)), st.engine.name)
        dim = len(next(iter(vecs.values()))) if vecs else None
        return VectorsOut(
            model=st.engine.name, dim=dim, vectors={k: v.tolist() for k, v in vecs.items()},
            missing=[k for k in dict.fromkeys(body.keys) if k not in vecs],
        )

    async def space_v2(st, space_id=None):
        space = await asyncio.to_thread(st.geometry.current, st.store, st.engine.name)
        if space_id is not None and space_id != space.space_id:
            raise HTTPException(409, {"code": "stale_space", "space_id": space.space_id, "model": space.model})
        return space

    def diagnostics_v2(space, wanted):
        return DiagnosticsV2(available=len(space.vectors), zero_residual=[k for k in wanted if k in space.zero],
                             invalid=[k for k in wanted if k in space.invalid])

    def metadata_v2(space, wanted):
        return {"model": space.model, "space_id": space.space_id, "dim": space.dim,
                "missing": [k for k in wanted if k not in space.vectors],
                "diagnostics": diagnostics_v2(space, wanted)}

    @app.post("/v2/profile", response_model=ProfileOutV2, dependencies=[Depends(auth)])
    async def profile_v2(body: ProfileInV2, st=Depends(state)):
        space = await space_v2(st)
        weights: dict[str, float] = {}
        for p in body.positives:
            weights[p.key] = weights.get(p.key, 0.0) + p.weight
        wanted = list(dict.fromkeys([*weights, *body.negatives]))
        found = await asyncio.to_thread(facets, space.vectors, weights)
        return ProfileOutV2(**metadata_v2(space, wanted),
                            facets=[FacetV2(**vars(f)) for f in found],
                            negatives=list(dict.fromkeys(k for k in body.negatives if k in space.vectors)))

    @app.post("/v2/similarity", response_model=SimilarityOutV2, dependencies=[Depends(auth)])
    async def compare_v2(body: SimilarityInV2, st=Depends(state)):
        space = await space_v2(st, body.space_id)
        if any(len(f.center) != space.dim or np.linalg.norm(f.center) < 1e-12 for f in body.facets):
            raise HTTPException(422, "facet center must be nonzero and match space dimension")
        wanted = list(dict.fromkeys([*body.candidates, *body.negatives]))
        cands = {k: space.vectors[k] for k in dict.fromkeys(body.candidates) if k in space.vectors}
        negs = {k: space.vectors[k] for k in body.negatives if k in space.vectors}
        results = await asyncio.to_thread(lambda: list(similarity_v2(cands, [f.center for f in body.facets], negs)))
        return SimilarityOutV2(**metadata_v2(space, wanted), results=results)

    @app.post("/v2/nearest", response_model=NearestOutV2, dependencies=[Depends(auth)])
    async def nearest_v2(body: NearestInV2, st=Depends(state)):
        space = await space_v2(st, body.space_id)
        if any(len(f.center) != space.dim or np.linalg.norm(f.center) < 1e-12 for f in body.facets):
            raise HTTPException(422, "facet center must be nonzero and match space dimension")
        negs = {k: space.vectors[k] for k in body.negatives if k in space.vectors}
        exclude = set(body.exclude)
        results = await asyncio.to_thread(
            nearest,
            space.vectors,
            [f.center for f in body.facets],
            negs,
            limit=body.limit,
            prefix=body.prefix,
            exclude=exclude,
        )
        return NearestOutV2(
            model=space.model,
            space_id=space.space_id,
            dim=space.dim,
            results=results,
            diagnostics=diagnostics_v2(space, list(dict.fromkeys(body.negatives))),
        )

    @app.post("/v2/shadow", response_model=ShadowOutV2, dependencies=[Depends(auth)])
    async def shadow_v2(body: ShadowInV2, st=Depends(state)):
        # Read the raw rows and construct centered geometry from the very same immutable copy.
        def calculate():
            revision, rows = st.store.geometry_snapshot(st.engine.name)

            class FrozenStore:
                version = revision

                def geometry_snapshot(self, model):
                    return revision, rows

            space = Geometry().current(FrozenStore(), st.engine.name)
            raw = {k: v for k, v in rows if k not in space.invalid}
            weights = {}
            for item in body.baseline:
                weights[item.key] = weights.get(item.key, 0.0) + item.weight
            base = {k: (raw[k], w) for k, w in weights.items() if k in raw and w != 0}
            candidates = list(dict.fromkeys(body.candidates))
            valid_raw = {k: raw[k] for k in candidates if k in raw}
            positive_raw = [(v, w) for v, w in base.values() if w > 0]
            negative_raw = [(v, -w) for v, w in base.values() if w < 0]

            def center(group):
                return _center(np.stack([v for v, _ in group]), np.array([w for _, w in group])) if group else None

            pos_center, neg_center = center(positive_raw), center(negative_raw)
            v1 = {k: (float(v @ pos_center) if pos_center is not None else 0.0) -
                     .5 * (float(v @ neg_center) if neg_center is not None else 0.0)
                  for k, v in valid_raw.items()} if body.baseline else {}
            positive = {}
            for item in body.positives:
                positive[item.key] = positive.get(item.key, 0.0) + item.weight
            found = facets(space.vectors, positive)
            centered = {k: space.vectors[k] for k in candidates if k in space.vectors}
            negative = {k: space.vectors[k] for k in body.negatives if k in space.vectors}
            v2 = {r["key"]: r["score"] for r in similarity_v2(centered, [f.center for f in found], negative)}
            # Bound the temporary response; refuse vectors rather than returning a partial coordinate set.
            include_vectors = body.include_vectors and (space.dim or 0) * len(candidates) <= 512000
            return ShadowOutV2(model=space.model, space_id=space.space_id, dim=space.dim, v1=v1, v2=v2,
                               missing_v1=[k for k in candidates if k not in v1],
                               missing_v2=[k for k in candidates if k not in v2],
                               missing_baseline=[k for k in weights if k not in raw],
                               missing_positive=[k for k in positive if k not in space.vectors],
                               missing_negative=[k for k in body.negatives if k not in space.vectors],
                               raw_vectors={k: v.tolist() for k, v in valid_raw.items()} if include_vectors else None,
                               centered_vectors={k: v.tolist() for k, v in centered.items()} if include_vectors else None)

        return await asyncio.to_thread(calculate)

    @app.post("/v2/vectors", response_model=VectorsOutV2, dependencies=[Depends(auth)])
    async def vectors_v2(body: VectorsInV2, st=Depends(state)):
        space = await space_v2(st, body.space_id)
        wanted = list(dict.fromkeys(body.keys))
        return VectorsOutV2(**metadata_v2(space, wanted),
                            vectors={k: space.vectors[k].tolist() for k in wanted if k in space.vectors})

    @app.post("/v2/project", response_model=ProjectOutV2, dependencies=[Depends(auth)])
    async def project_v2(body: ProjectInV2, st=Depends(state)):
        space = await space_v2(st, body.space_id)
        if any(len(f.center) != space.dim or np.linalg.norm(f.center) < 1e-12 for f in body.facets):
            raise HTTPException(422, "facet center must be nonzero and match space dimension")
        wanted = list(dict.fromkeys(body.keys))

        def calculate():
            if body.basis == "global":
                axes = st.geometry.global_axes(space)
            else:
                axes = fit_axes({k: space.vectors[k] for k in dict.fromkeys(body.fit_keys) if k in space.vectors})
            found = {k: space.vectors[k] for k in wanted if k in space.vectors}
            centers = {f.id: np.asarray(f.center, dtype=np.float64) for f in body.facets}
            return ProjectOutV2(
                **metadata_v2(space, wanted), basis=body.basis, explained=list(axes.explained),
                points=project(axes, found), facets=project(axes, centers),
                facet_cos=facet_cosines(found, [f.center for f in body.facets]))

        return await asyncio.to_thread(calculate)

    return app
