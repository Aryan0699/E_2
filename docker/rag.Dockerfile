# syntax=docker/dockerfile:1.7
# rag: custom-contract generation service (fsm-scg/rag/service.py):                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 , retrieval (the user's own Pinecone
#      account), generation with the user's own model key, Slither + solc security scan. Build context: the repo root.
# Shared versions (Python, torch, solc, OpenZeppelin) are set once, as build args, in docker-compose.yml.

ARG NODE_VERSION=24.14.1
ARG PYTHON_VERSION=3.12
ARG TORCH_VERSION=2.15.0
ARG SOLC_VERSION=0.8.28
ARG OZ_VERSION=5.7.0
ARG FOUNDRY_VERSION=v1.10.1

FROM ghcr.io/foundry-rs/foundry:${FOUNDRY_VERSION} AS foundry

# ── OpenZeppelin sources (the same pinned version core compiles against), for compiling and scanning ──
FROM node:${NODE_VERSION}-alpine AS oz
ARG OZ_VERSION
WORKDIR /opt/oz
RUN --mount=type=cache,target=/root/.npm \
    npm install --no-save --no-package-lock --ignore-scripts --no-fund --no-audit \
        "@openzeppelin/contracts@${OZ_VERSION}" "@openzeppelin/contracts-upgradeable@${OZ_VERSION}"

FROM python:${PYTHON_VERSION}-slim-bookworm AS py-base
ENV PYTHONDONTWRITEBYTECODE=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_NO_COMPILE=1

# ── Locked Python deps, with CPU torch ──
FROM py-base AS rag-venv
ARG TORCH_VERSION
COPY --from=ghcr.io/astral-sh/uv:0.8 /uv /usr/local/bin/uv
ENV UV_LINK_MODE=copy UV_COMPILE_BYTECODE=0 UV_PROJECT_ENVIRONMENT=/opt/rag \
    UV_HTTP_TIMEOUT=120 UV_CONCURRENT_DOWNLOADS=4
WORKDIR /src
COPY fsm-scg/rag/pyproject.toml fsm-scg/rag/uv.lock ./
# CPU torch first (the default Linux wheel is the CUDA build, +2.5 GB), then the locked deps without dev groups.
# Skipping torch alone still installs its locked CUDA dependencies. Exclude those too for this CPU-only image.
RUN --mount=type=cache,target=/root/.cache/uv \
    uv venv /opt/rag && uv pip install --python /opt/rag/bin/python "torch==${TORCH_VERSION}" --index-url https://download.pytorch.org/whl/cpu \
    && uv sync --frozen --no-dev --no-install-project --inexact --no-install-package torch --no-install-package triton \
        --no-install-package nvidia-cublas-cu12 --no-install-package nvidia-cuda-cupti-cu12 \
        --no-install-package nvidia-cuda-nvrtc-cu12 --no-install-package nvidia-cuda-runtime-cu12 \
        --no-install-package nvidia-cudnn-cu12 --no-install-package nvidia-cufft-cu12 \
        --no-install-package nvidia-curand-cu12 --no-install-package nvidia-cusolver-cu12 \
        --no-install-package nvidia-cusparse-cu12 --no-install-package nvidia-cusparselt-cu12 \
        --no-install-package nvidia-nccl-cu12 --no-install-package nvidia-nvjitlink-cu12 --no-install-package nvidia-nvtx-cu12 \
    && uv pip install --python /opt/rag/bin/python "slither-analyzer>=0.10,<1" \
    && find /opt/rag -depth -type d \( -name tests -o -name test -o -name __pycache__ \) -prune -exec rm -rf {} + \
    && rm -rf /opt/rag/lib/python*/site-packages/torch/include

# ── Embedding model, baked in (own layer) ──
FROM py-base AS rag-models
RUN --mount=type=cache,target=/root/.cache/pip pip install "huggingface_hub>=0.30"
RUN --mount=type=secret,id=hf_token,required=false \
    T="$(cat /run/secrets/hf_token 2>/dev/null || true)"; [ -n "$T" ] && export HF_TOKEN="$T"; \
    HF_HOME=/hf python -c "from huggingface_hub import snapshot_download as d; d('BAAI/bge-base-en-v1.5', allow_patterns=['*.json','*.txt','model.safetensors','1_Pooling/*'])"

# ── Runtime ──
FROM py-base AS rag
ARG SOLC_VERSION
RUN apt-get update && apt-get install -y --no-install-recommends tini ca-certificates curl && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 app \
    && install -d -o app -g app -m 700 /run/e2-secrets \
    && install -d -o app -g app -m 755 /app/fsm-scg/rag/data /app/fsm-scg/rag/artifacts
ADD --chmod=755 https://github.com/ethereum/solidity/releases/download/v${SOLC_VERSION}/solc-static-linux /opt/solc/solc-${SOLC_VERSION}
# Least → most frequently changed.
COPY --from=rag-models /hf /hf
COPY --from=oz /opt/oz/node_modules /opt/oz/node_modules
COPY --from=rag-venv /opt/rag /opt/rag
COPY --from=foundry /usr/local/bin/forge /usr/local/bin/forge
COPY --chown=app fsm-scg/rag /app/fsm-scg/rag
COPY --chmod=755 docker/entrypoint-rag.sh /usr/local/bin/entrypoint-rag
USER app
WORKDIR /app/fsm-scg/rag
ENV PATH=/opt/rag/bin:$PATH HF_HOME=/hf HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 \
    OZ_NODE_MODULES=/opt/oz/node_modules RAG_SOLC_BIN=/opt/solc/solc-${SOLC_VERSION} RAG_SLITHER_BIN=/opt/rag/bin/slither \
    RAG_FORGE_BIN=/usr/local/bin/forge RAG_JOBS_DIR=/app/fsm-scg/rag/artifacts/service_jobs \
    RAG_SERVICE_HOST=0.0.0.0 RAG_SERVICE_ALLOW_NETWORK=1 RAG_SERVICE_PORT=8765
EXPOSE 8765
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=40 \
    CMD curl -fsS -H "x-rag-token: $(cat /run/e2-secrets/rag-token 2>/dev/null)" http://127.0.0.1:8765/health >/dev/null || exit 1
ENTRYPOINT ["/usr/bin/tini", "--", "entrypoint-rag"]
CMD ["python", "service.py"]
