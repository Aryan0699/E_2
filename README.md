# Ethereum AI wallet agent

An access layer between an existing AI model and an Ethereum wallet, built for **Inter IIT Tech Meet 15.0**
(Ethereum Foundation problem statement: [docs/Ethereum_Foundation.md](docs/Ethereum_Foundation.md)). The user asks in
natural language; a local input firewall protects secrets and private details; a selectable agent runtime builds
transactions through MCP tools; the host simulates them on private Anvil forks under deterministic policy; a fresh
reviewer checks intent; and the user's own wallet sends them (or, for an explicitly opted-in plain transfer, the user's own on-chain Autopay vault pays it within limits the contract enforces). Core then
verifies the result on chain.

## Current status

Implemented: account + SIWE sign-in, authenticated WebSocket chat with attachments (images/PDF with OCR), firewall
before model, two selectable runtimes (**minimal** builder/reviewer and **planned** planner-assisted), host-owned
transaction queue, policy checks, fork simulation, reviewed publication of the stored simulation, wallet execution with
on-chain verification, ERC-20/native Uniswap V3 swaps and approvals, exact base-unit conversion, Autopay, phonebook,
policy editor and token-approval revocation. This is a hackathon prototype, not a production release: see the
[security analysis](docs/SECURITY_ANALYSIS.md) and each spec's "Known issues" section.

## Packages

- `core/`: API/WebSocket host, authentication, encrypted databases, firewall bridge, policy, MCP tools, simulation,
  transaction preparation, execution verification, Autopay.
- `agents/openai-sdk/`: minimal and planned runtimes (builder, reviewer, planner) loaded in-process by core.
- `frontend/`: React + Vite + wagmi chat, activity, permissions, phonebook and ticket review UI.
- `ui/`: Design system, Stitch CLI workspace, ChatGPT/Claude mobile design specs, and reference assets.
- `input_firewall/`: Python prompt-injection/entity pipeline, launched and owned by core.
- `contracts/`: cross-boundary JSON schemas.

## Quick start

Prerequisites: Node.js >= 22.9, Python 3.11 to 3.14, [Foundry](https://book.getfoundry.sh/) (`anvil` on `PATH`),
Tesseract and Poppler (`tesseract`, `pdftoppm`) for attachment OCR, a Linux/macOS keyring for database keys, and a
model provider key for the agent runtime. Each package has its own install; there is no root workspace build.
## Documentation

- [Current architecture audit](docs/repository-architecture-audit.md): release readiness, high/medium/low changes,
  schema decisions, redundancy, and verification evidence.
- [Database tables and columns](docs/database-tables-and-columns.md): final migrations 1–25 and vault/adapter schemas.
- [Orchestrator](docs/orchestrator.md): deterministic checks, policy, simulation, tracing, and preparation records.
- [Execution](docs/execution.md): proposal review, browser-wallet submission, and on-chain verification.
- [Transaction simulator](docs/simulator.md): one private Anvil fork per request.
- [Smart Contract Mode](docs/spec/smart-contract-mode.md) covers generation, analysis, and deployment in chat.
- [Smart contract generation pipeline](docs/spec/smart-contract-generation-pipeline.md) covers routing, build checks, artifacts, and deployment review.
- [Frontend](frontend/README.md): connected pages, sign-in, configuration, and verification commands.
- [UI & Stitch Design System](ui/README.md): ChatGPT/Claude-inspired design system, Stitch tokens, and onboarding spec.
- [OpenAI SDK agent](agents/openai-sdk/README.md): model loop, MCP filter, clarification, and storage adapters.
- [Minimal wallet agent](agents/openai-sdk/src/minimal/README.md): alternative single-agent runtime using the existing tools;
  start it with `npm run http:minimal` in `core`.

## Development entry points

Each package currently owns its install and scripts; there is not yet a root workspace command.

```bash
# 1. Input firewall (once; CPU-only PyTorch first, see input_firewall/README.md)
cd input_firewall
python3 -m venv .venv
.venv/bin/python -m pip install 'torch==2.15.0' --index-url https://download.pytorch.org/whl/cpu
.venv/bin/python -m pip install -e .

# 2. Agent runtime and core (copy each .env.example to .env and fill it in; never commit .env files)
cd ../agents/openai-sdk && npm install        # model settings (OPENAI_*), planner/executor limits
cd ../../core && npm install                  # HTTP_ALLOWED_ORIGINS, AUTH_*, SIMULATOR_*, AUTOPAY_*, ...

# 3. Start the API host with ONE runtime
npm run http:minimal      # single builder + reviewer
# or
npm run http:planned      # planner + coordinator + builder + reviewer
# (npm run http uses CHAT_AGENT_MODULE; code default is minimal)

# 4. UI (second terminal)
cd ../frontend && npm install && cp .env.example .env && npm run dev   # http://localhost:5173
```

Core requires `HTTP_ALLOWED_ORIGINS` (include `http://localhost:5173`), `AUTH_SIWE_DOMAIN` (`localhost:5173`),
`AUTH_CHAIN_IDS` and `AUTH_RPC_URL`. The first start downloads the Prompt Guard 2 model (`FIREWALL_AUTO_DOWNLOAD_MODEL`)
and can take minutes; `/health/ready` reports readiness. Set `SIMULATOR_ENABLED=true` with a `SIMULATOR_FORK_URL` for
simulation. See each package's `.env.example`. Do not put secrets in frontend `VITE_*` variables: Vite inlines them into
the public bundle.

Checks: `npm run typecheck` and `npm test` in `core/`; `npm run typecheck`, `npm run lint`, `npm test` in `frontend/`.

## Documentation

Start with the [system specification](SYSTEM_SPECIFICATION.md): architecture diagram, module breakdown, communication and
trust boundaries, and the **full documentation index** (current specs under [docs/spec/](docs/spec/), historical
documents marked as superseded).

- [Current behavior and remaining work](docs/implementation-handover.md)
- [Frontend spec](docs/spec/frontend.md) (what the browser stores and sends, known issues)
- [Firewall spec](docs/spec/firewall.md) (includes the compute budget)
- [Security analysis](docs/SECURITY_ANALYSIS.md)

## Components used vs built by us

| Existing open-source component | Used for |
|---|---|
| Llama Prompt Guard 2 (Meta, via Hugging Face; PyTorch CPU) | Stage 4 prompt-injection classification |
| Presidio + spaCy `en_core_web_sm` | Stage 3 entity detection (addresses, names, amounts, dates) |
| OpenAI Agents SDK (`@openai/agents`) | Builder, planner and reviewer agent loops (any OpenAI-compatible endpoint via `OPENAI_BASE_URL`) |
| Model Context Protocol SDK (`@modelcontextprotocol/sdk`) | Stdio tool server and client |
| viem, wagmi | Chain reads, SIWE message, ABI encoding, receipts; browser wallet connection and signing requests |
| Foundry Anvil | Private fork per simulation |
| SQLCipher (`better-sqlite3-multiple-ciphers`), OS keyring (`@napi-rs/keyring`) | Encrypted application and vault databases |
| Tesseract, Poppler (`pdftoppm`) | OCR of image and PDF attachments |
| crawlee, Playwright, Mozilla Readability | Web page extraction for the `extract` tool |
| Uniswap V3 (QuoterV2, SwapRouter, factory) | On-chain quotes and swap execution targets |
| Express, ws, zod, pino, React, Vite, Tailwind, vitest | Server, validation, logging, UI, build and tests |

| Built by the team |
|---|
| Firewall pipeline integration: canonicalization/decoding, deterministic secret and seed-phrase blocking, entity placeholders, encrypted vault with IPC commit protocol (`input_firewall/`, `core/src/firewall/`) |
| Reference gate: scoped placeholder resolution on tool input, masking on tool output, owner-only rehydration, reference-origin provenance (`core/src/chat/`) |
| Two runtimes on shared startup: minimal builder/reviewer and planner + code coordinator with persistent workflow state (`agents/openai-sdk/src/`) |
| Host-owned transaction queue, fresh intent reviewer, publication of the stored simulation (`agents/openai-sdk/src/minimal/`, `core/src/transactions/`) |
| MCP tool suite: exact `to_base_units`, `reference_calculator`, `resolve`, `build_*`, `swap_tokens`, `read_chain`, `extract`, and trusted per-call host identity (`core/src/mcp/`) |
| Deterministic policy engine (per-transaction/prompt/daily/monthly/gas limits, across-wallet limits, blocked contacts) and orchestrator (`core/src/policy/`, `core/src/orchestrator/`) |
| Fork-session simulator with asset-diff reports (`core/src/simulator/`) |
| Execution tickets, claim/authorize/report protocol, receipt verification, recovery (`core/src/execution/`) |
| Autopay v2: user-deployed `AutopayVault` contract (hard policy on chain), local gas-only executor, soft policy, router, executor and audit (`core/src/autopay/`, see `docs/spec/autopay.md`) |
| Accounts, SIWE sessions, lockout, policy unlock (`core/src/auth.ts`) |
| Frontend: shared execution controller and runner, realtime socket with resubscribe, workflow/trace views, approvals revocation, Autopay panel (`frontend/`) |

## Compute & resource usage

Measured numbers are not recorded here. The firewall's compute budget (model size, memory, latency) is documented in
[docs/spec/firewall.md](docs/spec/firewall.md); this section lists what a run starts and the configuration that bounds it.

| Process | Started by | Configuration (default) |
|---|---|---|
| Core HTTP + WebSocket host, with the agent runtime in-process | `npm run http:minimal` / `http:planned` | `HTTP_HOST` (127.0.0.1), `HTTP_PORT` (8787), `CHAT_MAX_RUNS_PER_USER` (2), `CHAT_MAX_PENDING_FIREWALL` (8), `CHAT_RUN_TIMEOUT_MS` (300000), `CHAT_MAX_TEXT_CHARS` (8000), `EXECUTOR_MAX_TURNS` (6), `MODEL_MAX_TOKENS_PER_TURN` (100000), `PLANNER_MAX_STEPS` (6, planned only) |
| MCP tool server child (stdio) | agent runtime (`MCPServerStdio`) | `MCP_COMMAND` (node), `MCP_ARGS`, `MCP_ALLOWED_TOOLS`; 30 s client start timeout; `HTTP_TIMEOUT_MS` (10000) for its external calls |
| Python firewall worker (plus a second one inside the MCP child for `extract`) | core `PythonWorker` | `FIREWALL_PYTHON_BIN`, `FIREWALL_PRELOAD_MODEL` (true), `FIREWALL_STARTUP_TIMEOUT_MS` (300000), `FIREWALL_REQUEST_TIMEOUT_MS` (150000), `FIREWALL_MAX_MESSAGE_BYTES` (4 MiB), `FIREWALL_AUTO_DOWNLOAD_MODEL` (true) |
| Anvil forks (on demand, loopback ports) | simulator in the MCP child, lazily on first simulate | `SIMULATOR_ENABLED` (false), `SIMULATOR_ANVIL_BIN` (anvil), `SIMULATOR_FORK_URL`, `SIMULATOR_FORK_BLOCK` (latest), `SIMULATOR_MAX_SESSIONS` (4), `SIMULATOR_SESSION_TIMEOUT_MS` (120000), `SIMULATOR_TIMEOUT_MS` (30000), `SIMULATOR_MAX_RESTARTS` (3) |
| OCR child processes (short-lived) | attachment extraction | `tesseract`, `pdftoppm` invoked per upload (`core/src/chat/document-extraction.ts`) |
| Frontend dev server | `npm run dev` in `frontend/` | `VITE_API_URL`, `API_PROXY_TARGET`, `VITE_CHAIN_IDS`, `VITE_RPC_URL_<id>` |

Autopay: `AUTOPAY_ENABLED` (false). Limits are not server settings: each user sets them in their own vault contract from the Autopay page (`docs/spec/autopay.md`).
Model calls (builder, planner, reviewer) go to the configured provider (`OPENAI_BASE_URL` may point to a local
gateway); chain RPC and explorer calls are external. Database files live in `core/data/`.
