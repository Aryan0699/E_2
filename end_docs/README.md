# Sanctum AI — Setup, Dependencies and Resource Usage

> Team 0000 — Access Layer for AI and Ethereum Wallets (end-term submission).
>
> Sanctum AI is a **self-hosted access layer** between an existing AI model and the user's Ethereum wallet. The model
> understands requests and proposes transactions; deterministic code on the user's machine screens inputs, hides
> private data, enforces permissions, simulates every transaction, and hands it to the **user's own wallet** to sign.
> No component is operated by the team.

Documentation map: `00_INDEX.md` (reading order and rubric traceability), `components.md`, `failure_analysis.md`,
component reports `01`–`10`.

---

## 1. Quick start (Docker, recommended)

**Needs:** Docker with Compose v2, ~12 GB free disk for the first build, no GPU, no Hugging Face account. A browser
wallet extension (MetaMask, Rabby or any EIP-1193 wallet) with a **test account** on Sepolia.

```bash
git clone <repo-url> && cd <repo>
./start.sh                                        # build and start; UI on http://localhost:8080
./start.sh logs | ./start.sh status | ./start.sh down | ./start.sh reset   # reset deletes all data (asks first)
```

Nothing has to be configured before the first start: open the app, sign in with the wallet, and add a model provider
and API key under **Settings → Developer → API keys** (any OpenAI-compatible endpoint, including a local Ollama/vLLM
server). Optional overrides (e.g. your own RPC URLs) go in `docker/local.env`; defaults are in `docker/core.env`.

What happens on first start: database keys, the Autopay master key and the RAG token are generated into a private
Docker volume (`/run/e2-secrets`); firewall and embedding models are already baked into the images; the Solidity
corpus is built. Later starts reuse everything without downloads.

| Container | Contents | Port |
|---|---|---|
| `web` | nginx + built UI; proxies `/api`, `/api/ws` | **8080** (only published port) |
| `core` | HTTP/WS server, agent runtime, MCP tool server, firewall worker, simulator (Anvil), execution, Autopay executor | internal (8787) |
| `rag` | Contract retrieval, generation and validation service | internal (8765) |

> The Docker image starts the **planned** runtime (`docker/core.Dockerfile`); set `CHAT_AGENT_MODULE` to the minimal
> runtime to use the single-agent architecture (the better-scoring one in our evaluation, see `failure_analysis.md`
> Part D).

## 2. Manual setup (development)

**Prerequisites:** Node.js ≥ 22.9, Python 3.11–3.14, Foundry (`anvil` on PATH), Tesseract + Poppler (OCR), an OS
keyring (Linux Secret Service / macOS Keychain), an API key for any OpenAI-compatible provider **or** a local
Ollama/vLLM server.

```bash
# 1. environment files (never commit .env files)
cp agents/openai-sdk/.env.example agents/openai-sdk/.env
cp core/.env.example core/.env
cp frontend/.env.example frontend/.env

# 2. input firewall (CPU-only torch)
cd input_firewall && python3 -m venv .venv
.venv/bin/python -m pip install 'torch==2.15.0' --index-url https://download.pytorch.org/whl/cpu
.venv/bin/python -m pip install -e . && cd ..

# 3. agents + core (pick one runtime)
cd agents/openai-sdk && npm install && cd ../..
cd core && npm install
npm run http:minimal          # single builder + reviewer   (or: npm run http:planned)

# 4. frontend (second terminal)
cd frontend && npm install && npm run dev      # http://localhost:5173

# 5. optional: Solidity RAG service for custom contracts
#    see fsm-scg/rag/README.md (uv project on RAG_SERVICE_URL)
```

Open the UI, connect the wallet, sign in with password + Sign-In with Ethereum, then set limits on the **Permissions**
page before the first transaction (a wallet with no saved policy is unrestricted — see `failure_analysis.md` C2).

## 3. Configuration

| Variable (file) | Purpose |
|---|---|
| `OPENAI_API_KEY`, `OPENAI_MODEL`, `OPENAI_BASE_URL` (`agents/openai-sdk/.env`) | Model provider; base URL can point to a local Ollama/vLLM server. Providers can also be set in the UI (Settings), keys stored encrypted |
| `AUTH_CHAIN_IDS`, `AUTH_RPC_URL`, `SEPOLIA_RPC_URL` (`core/.env`) | Allowed chains and RPC (any provider or your own node) |
| `SIMULATOR_ENABLED`, `SIMULATOR_FORK_URL`, `SIMULATOR_MAX_SESSIONS` | Fork simulation |
| `ETHERSCAN_API_KEY` | ABI/source lookups (optional) |
| `CHAT_AGENT_MODULE` | `minimal` or `planned` runtime |
| `AUTOPAY_ENABLED` | Off by default (Docker: on) |
| `CONTRACT_LLM_*`, `RAG_SERVICE_URL`, `RAG_SERVICE_TOKEN`, `CONTRACT_LLM_REDACTION` | Smart Contract Mode (optional); set redaction `on` for more privacy |
| `CONSOLE_LOG_MODE` | Keep unset in demos — `debug`/`firewall` print values to the console |

## 4. Dependencies

| Layer | Main dependencies |
|---|---|
| Runtime | Node.js 24.14.1 (Docker) / ≥ 22.9, Python 3.12 (Docker) / 3.11–3.14, Foundry v1.10.1 |
| Firewall | PyTorch 2.15.0 CPU, Hugging Face Transformers, Presidio, `eth_keys`; models `Horizon-Labs/prompt-injection-guard-base` @ `fc071c57`, `gravitee-io/bert-small-pii-detection` |
| Agents | OpenAI Agents SDK (JS), MCP SDK |
| Core | Express, ws, zod, pino, viem, `better-sqlite3-multiple-ciphers` (SQLCipher), OS keyring |
| Frontend | React, Vite, Tailwind, wagmi 3.7.11 (`injected()`), viem |
| Contracts | solc 0.8.39, OpenZeppelin Contracts 5.7.0 / Wizard 0.10.17, Slither, forge |
| RAG | `bge-base-en-v1.5`, BM25, Pinecone (user's own account), tree-sitter |
| Extraction | Tesseract, Poppler, crawlee, Playwright (headless Chromium), Readability |
| Tests | vitest, node test runner, the `testing/` harness |

Full component list with information access and signing authority: `components.md`.

## 5. Resource usage

| Resource | Measured | Source |
|---|---|---|
| Disk (Docker first build) | ~12 GB | README build notes |
| Firewall models on disk | Horizon 1.23 GB, BERT 114 MB | firewall evaluation |
| Firewall peak RAM | 1,974 MB (evaluation process) — README quotes 2.0 GB | `input_firewall/eval/result_final/runs/latency_bench.json` |
| Firewall model load | BERT 3.21 s, Horizon 6.67 s | same |
| Firewall latency, typed prompt < 1 KB | median 62.6 ms, p95 107.2 ms (README quotes 136 / 257 ms from another run) | same |
| Firewall latency, document 4–12 KB / > 12 KB | median 1.98 s / 8.92 s | same |
| GPU | Not needed (CPU only; i5-13420H, 4 threads) | — |
| Simulation | 1 Anvil process per request, ≤ 4 concurrent (configurable) | report 05 |
| Agent per request (end-to-end harness) | median 16.2 s (minimal) / 28.4 s (planned); ~20k tokens | report 10 |
| Token budgets | 100k per turn, 300k per planned workflow, planner 20k | report 03 |
| Core + frontend RAM, total system RAM | ["INFO MISSING": not measured as a whole] | — |
| Full end-to-end test run (305 cases) wall-clock | ["INFO MISSING"] | — |

## 6. Running the tests

```bash
cd core && npm run typecheck && npm test                    # unit (344/349 pass; 5 known failures, failure_analysis C1)
cd core && RUN_SIMULATOR_E2E=1 RUN_EXECUTION_E2E=1 npm test # integration on local Anvil (55/55)
cd agents/openai-sdk && npm run test:minimal && npm run test:planned
cd frontend && npm test
cd input_firewall && .venv/bin/python -m unittest discover -s input_guardrails/tests -t .
cd testing && npm run test:unit                              # harness self-tests
cd testing && TEST_AGENT_RUNTIME=minimal npm run test:run -- --suite suites/native-transfers.json
```

Firewall evaluation (≈1.5 h CPU for the final pair): `input_firewall/eval/RUNBOOK.md`. Results and failures:
`tests/results.*` ["INFO MISSING": export pending] and `failure_analysis.md`.

## 7. Safety notes for running demos

- Use test accounts and synthetic data only; Sepolia or a local Anvil chain.
- Configure spending limits before transacting.
- Keep `CONSOLE_LOG_MODE` unset; never put secrets in `VITE_*` variables.
