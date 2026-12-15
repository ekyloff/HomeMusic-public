# Build context: embedder/ (see docker-compose.yml). PyTorch wheels bring their own CUDA 12.4 libraries;
# the driver comes from the host (Docker Desktop + WSL2, `deploy.resources.reservations.devices`).
FROM python:3.12-slim-bookworm
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 \
    UV_PROJECT_ENVIRONMENT=/opt/venv UV_LINK_MODE=copy \
    PATH=/opt/venv/bin:$PATH \
    LD_LIBRARY_PATH=/opt/venv/lib/python3.12/site-packages/nvidia/cudnn/lib:/opt/venv/lib/python3.12/site-packages/nvidia/cublas/lib \
    HF_HOME=/models/hf HF_HUB_DISABLE_TELEMETRY=1 \
    UV_CONCURRENT_INSTALLS=2 UV_CONCURRENT_DOWNLOADS=4
# ~7 GB of CUDA wheels: few parallel unpacks — the build ran the WSL VM out of memory. The wheels are kept in a
# cache of BuildKit between builds (not in the image): a new uv.lock downloads only what changed, not torch again
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=ghcr.io/astral-sh/uv:0.10.8 /uv /usr/local/bin/uv
WORKDIR /app
COPY pyproject.toml uv.lock ./
RUN --mount=type=cache,target=/root/.cache/uv uv sync --frozen --no-dev --extra gpu --no-install-project
COPY . ./
RUN --mount=type=cache,target=/root/.cache/uv rm -rf /app/.venv && uv sync --frozen --no-dev --extra gpu
ENV OMP_NUM_THREADS=4 MKL_NUM_THREADS=4 OPENBLAS_NUM_THREADS=4 NUMEXPR_NUM_THREADS=4
EXPOSE 8090
CMD ["uvicorn", "app.main:create_app", "--factory", "--host", "0.0.0.0", "--port", "8090", "--no-access-log"]
