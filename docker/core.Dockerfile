# syntax=docker/dockerfile:1.7
# core: HTTP/WS server + chat agent (in-process) + MCP tool server (stdio) + input-firewall worker (stdio)
#       + anvil simulation forks + forge + tesseract + headless Chromium. Stdio children share their parent's
#       container, so they all live here. Build context: the repo root.
# Layers are ordered least- to most-frequently changed: system → models → deps → source.
# Shared versions (Node, Python, torch, solc) are set once, as build args, in docker-compose.yml.

ARG NODE_VERSION=24.14.1
ARG PYTHON_VERSION=3.12
ARG FOUNDRY_VERSION=v1.10.1
ARG TORCH_VERSION=2.15.0
ARG SOLC_VERSION=0.8.28

FROM node:${NODE_VERSION}-bookworm-slim AS node-bin
FROM ghcr.io/foundry-rs/foundry:${FOUNDRY_VERSION} AS foundry

# ── Node dependencies (native modules build here, with the full toolchain; only the output is copied on) ──
FROM node:${NODE_VERSION}-bookworm AS node-deps
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm_config_fund=false npm_config_audit=false npm_config_update_notifier=false
WORKDIR /app
COPY core/package.json core/package-lock.json core/
COPY agents/openai-sdk/package.json agents/openai-sdk/package-lock.json agents/openai-sdk/
# Production deps only, plus tsx (core runs its TypeScript directly). Browsers come later (headless shell only).
RUN --mount=type=cache,target=/root/.npm \
    cd core && npm ci --omit=dev --ignore-scripts && npm rebuild --omit=dev \
    && npm install --save-prod --package-lock=false --omit=dev --ignore-scripts tsx@4.23.15 \
    && node --import tsx -e "" \
    && cd ../agents/openai-sdk && npm ci --omit=dev --ignore-scripts && npm rebuild --omit=dev
# Trim docs, source maps, and TypeScript sources.
# Keep test directories: Playwright's CLI loads lib/mcp/test/testBackend at startup.
RUN find /app -path '*/node_modules/*' \( -name '*.md' -o -name '*.map' -o -name '*.ts' ! -name '*.d.ts' -o -name 'CHANGELOG*' \) -type f -delete \
    && find /app -path '*/node_modules/*' -type d \( -name docs -o -name example -o -name examples \) -prune -exec rm -rf {} + \
    && rm -rf /app/core/node_modules/playwright-core/.local-browsers

# ── Python venv for the input firewall ──
FROM python:${PYTHON_VERSION}-slim-bookworm AS py-base
ENV PYTHONDONTWRITEBYTECODE=1 PIP_DISABLE_PIP_VERSION_CHECK=1 PIP_NO_COMPILE=1

FROM py-base AS fw-venv
ARG TORCH_VERSION
# CPU torch: the default Linux wheel on PyPI is the CUDA build (+2.5 GB of NVIDIA libraries) even without a GPU.
RUN --mount=type=cache,target=/root/.cache/pip \
    python -m venv /opt/fw \
    && /opt/fw/bin/pip install "torch==${TORCH_VERSION}" --index-url https://download.pytorch.org/whl/cpu
COPY input_firewall/requirements.txt /tmp/fw-requirements.txt
RUN --mount=type=cache,target=/root/.cache/pip \
    /opt/fw/bin/pip install -r /tmp/fw-requirements.txt \
    && find /opt/fw -depth -type d \( -name tests -o -name test -o -name __pycache__ \) -prune -exec rm -rf {} + \
    && rm -rf /opt/fw/lib/python*/site-packages/torch/include /opt/fw/lib/python*/site-packages/caffe2

# ── Firewall models, baked in (users need no Hugging Face account). Own stage = own layer: a code change never
#    re-downloads or re-pushes them. HF_TOKEN is an optional BuildKit secret, only if a repo is ever gated. ──
FROM fw-venv AS fw-models
ARG HORIZON_REVISION=fc071c5754f8cf2edce9dc1d7fd3513ef9287007
ARG GRAVITEE_REPO=gravitee-io/bert-small-pii-detection
WORKDIR /src
COPY input_firewall/input_guardrails input_guardrails
RUN --mount=type=secret,id=hf_token,required=false \
    T="$(cat /run/secrets/hf_token 2>/dev/null || true)"; [ -n "$T" ] && export HF_TOKEN="$T"; \
    /opt/fw/bin/python -m input_guardrails.scripts.download_models --output /models/horizon --revision "$HORIZON_REVISION" \
    && /opt/fw/bin/python -c "from huggingface_hub import snapshot_download as d; d(repo_id='${GRAVITEE_REPO}', local_dir='/models/gravitee-bert-small-pii', allow_patterns=['config.json','model.safetensors','tokenizer.json','tokenizer_config.json','special_tokens_map.json','vocab.txt'])" \
    && rm -rf /models/*/.cache

# ── Runtime ──
FROM py-base AS core
ARG SOLC_VERSION
# tesseract: OCR for scanned PDF / image attachments. libdbus: loaded by the keyring module even when key files are
# used. tini: PID 1 that reaps the many child processes (MCP server, firewall worker, anvil forks, Chromium).
RUN apt-get update && apt-get install -y --no-install-recommends \
        tesseract-ocr tesseract-ocr-eng libdbus-1-3 tini ca-certificates curl git \
    && rm -rf /var/lib/apt/lists/*
COPY --from=node-bin /usr/local/bin/node /usr/local/bin/node
# Mount points exist in the image so the named volumes start with these owners and modes (0700 for key files).
RUN useradd --create-home --uid 10001 app \
    && install -d -o app -g app -m 700 /run/e2-secrets && install -d -o app -g app -m 700 /data
# Headless Chromium for the extract tool (shell only: about a third of full Chromium) + its system libraries.
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
COPY --from=node-deps /app/core/node_modules/playwright-core /tmp/pw/node_modules/playwright-core
COPY --from=node-deps /app/core/node_modules/playwright /tmp/pw/node_modules/playwright
RUN node /tmp/pw/node_modules/playwright/cli.js install --with-deps --only-shell chromium \
    && rm -rf /tmp/pw /var/lib/apt/lists/* && chmod -R a+rX /opt/ms-playwright
# Solidity toolchain: anvil (simulation forks), forge (generated contract tests), a pinned solc so forge never
# downloads one on first use (other versions land in the foundry-cache volume).
COPY --from=foundry /usr/local/bin/forge /usr/local/bin/anvil /usr/local/bin/
ADD --chmod=755 https://github.com/ethereum/solidity/releases/download/v${SOLC_VERSION}/solc-static-linux /opt/solc/solc-${SOLC_VERSION}
# Least → most frequently changed.
COPY --from=fw-models --chown=app /models /models
COPY --from=fw-venv /opt/fw /opt/fw
COPY --from=node-deps /app/core/node_modules /app/core/node_modules
COPY --from=node-deps /app/agents/openai-sdk/node_modules /app/agents/openai-sdk/node_modules
COPY --chown=app core /app/core
COPY --chown=app agents/openai-sdk /app/agents/openai-sdk
COPY --chown=app input_firewall/input_guardrails /app/input_firewall/input_guardrails
COPY --chown=app input_firewall/pyproject.toml input_firewall/requirements.txt /app/input_firewall/
COPY --chown=app contracts /app/contracts
COPY --chmod=755 docker/entrypoint-core.sh /usr/local/bin/entrypoint-core
USER app
RUN mkdir -p /home/app/.svm/${SOLC_VERSION} /home/app/.foundry \
    && cp /opt/solc/solc-${SOLC_VERSION} /home/app/.svm/${SOLC_VERSION}/solc-${SOLC_VERSION}
WORKDIR /app/core
ENV NODE_ENV=production HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HOME=/home/app
EXPOSE 8787
HEALTHCHECK --interval=15s --timeout=5s --start-period=180s --retries=20 \
    CMD curl -fsS http://127.0.0.1:8787/health/ready >/dev/null || exit 1
ENTRYPOINT ["/usr/bin/tini", "--", "entrypoint-core"]
CMD ["node", "--import", "tsx", "scripts/start-planned-chat.ts"]
