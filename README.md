<!-- Top banner -->
<div align="center">

<img src="docs/assets/sanctum-logo.png" alt="Sanctum Logo" width="120" />

<h1>Sanctum: Secure AI Access Layer for Ethereum Wallets</h1>

<p>
A local, defence-in-depth layer between an <b>AI model</b> and your <b>Ethereum wallet</b>: an
<b>input firewall</b> that keeps secrets and personal data away from the model, <b>placeholder-only tool I/O</b>,
<b>two selectable agent architectures</b>, a <b>deterministic policy engine</b>, <b>fork simulation</b>,
an <b>independent intent reviewer</b>, and <b>self-custodial signing</b>. The model proposes and the user decides.
</p>

<p>
<a href="#system-overview"><img src="https://img.shields.io/badge/OVERVIEW-7c3aed?style=for-the-badge&logo=readme&logoColor=white" alt="Overview"></a>
<a href="#system-architecture"><img src="https://img.shields.io/badge/ARCHITECTURE-4c1d95?style=for-the-badge" alt="Architecture"></a>
<a href="#security-model"><img src="https://img.shields.io/badge/SECURITY-a855f7?style=for-the-badge" alt="Security"></a>
<a href="#setup-and-run-instructions"><img src="https://img.shields.io/badge/SETUP-6d28d9?style=for-the-badge" alt="Setup"></a>
</p>

<p>
<img src="https://img.shields.io/badge/Ethereum-Sepolia-3C3C3D?logo=ethereum&logoColor=white" alt="Ethereum Sepolia">
<img src="https://img.shields.io/badge/Node.js-%E2%89%A522.9-339933?logo=nodedotjs&logoColor=white" alt="Node.js">
<img src="https://img.shields.io/badge/Python-3.11--3.14-3776AB?logo=python&logoColor=white" alt="Python">
<img src="https://img.shields.io/badge/React-Vite-61DAFB?logo=react&logoColor=black" alt="React">
<img src="https://img.shields.io/badge/Foundry-Anvil-F05032" alt="Foundry Anvil">
<img src="https://img.shields.io/badge/MCP-tools-000000" alt="MCP">
</p>

<sub>Built for <b>Inter IIT Tech Meet 15.0</b>, Ethereum Foundation problem statement
(<a href="docs/Ethereum_Foundation.md">docs/Ethereum_Foundation.md</a>). Hackathon prototype, not a production release.</sub>

</div>

---

## System Overview

Sanctum lets a user manage an Ethereum wallet in plain language: check balances, send ETH and tokens, swap on
Uniswap V3, manage approvals, call contracts, and generate, analyze and deploy smart contracts. It never hands the AI
model the keys, the secrets or the final say.

Ordinary chat messages pass through a **local input firewall** before any model sees them. The firewall blocks secrets and
replaces addresses, names, amounts and other personal data with **placeholders** such as `<Placeholder_Public_address1>`.
The agent works only with these placeholders. Tools resolve them on the host and mask their outputs again, so real
values never travel back to the model. Every transaction the agent builds is checked by a **deterministic policy
engine**, **simulated on a private Anvil fork**, and checked against the user's request by a **fresh, independent
reviewer model**. Only then is it handed to the **user's own wallet** to sign. With Autopay, a plain transfer can be
paid from the user's own on-chain vault, within limits the contract enforces. Core then **verifies the result on chain**.

## Request Flow

A request moves through the layers in order. Each layer can stop it, and the trace records which one did.

```mermaid
flowchart LR
  U[User message<br/>+ attachments] --> FW[Input firewall<br/>4 stages, local]
  FW -- BLOCK --> X1[Refused, never stored raw]
  FW -- ALLOW / SUSPICIOUS<br/>placeholders only --> AG[Agent runtime<br/>minimal or planned]
  AG <--> T[MCP tools<br/>reference gate: resolve in, mask out]
  AG --> Q[Host-owned<br/>transaction queue]
  Q --> P[Policy engine<br/>deterministic]
  P --> S[Fork simulation<br/>private Anvil]
  S --> R[Intent reviewer<br/>fresh model]
  R -- approve --> W{Approval mode}
  W -- Manual approval --> WAL[User's wallet signs]
  W -- Autopay --> V[User's AutopayVault<br/>on-chain limits]
  WAL --> C[On-chain verification]
  V --> C
```

1. **Firewall.** The message is canonicalised and decoded, checked for secrets (keys, seed phrases, tokens),
   entity-masked, and scored for prompt injection. Blocked input reaches no model and no tool.
2. **Agent.** The selected runtime plans and calls MCP tools with placeholders. The *reference gate* swaps
   placeholders for real values inside the host and masks every tool output before the model sees it.
3. **Queue.** Builders such as `build_txn`, `build_smart_txn` and `swap_tokens` add transactions to a queue the host
   owns. The model never hands raw calldata to the wallet.
4. **Policy and simulation.** Per-transaction, per-prompt, daily, monthly and gas limits, blocked contacts and allowed
   operations are checked in code. The batch is then run on a private fork, and the asset changes are reported.
5. **Review.** A new reviewer model, with no memory of the builder's reasoning, compares what was built with what the
   user asked. It can approve, ask for a rebuild, or refuse.
6. **Execution.** The user signs in their own wallet (or Autopay pays a plain transfer), and core checks the receipts.

## System Architecture

```mermaid
flowchart TB
  subgraph Browser
    FE[Frontend: React + Vite + wagmi<br/>chat, activity, permissions, phonebook, settings]
  end
  subgraph Core["core/ (Node.js host)"]
    HTTP[HTTP + WebSocket API<br/>SIWE auth, sessions]
    CHAT[Chat service<br/>trace, telemetry, attachments + OCR]
    GATE[Reference gate<br/>placeholder resolve / mask]
    POL[Policy engine + orchestrator]
    SIM[Simulator<br/>Anvil fork sessions]
    EXE[Execution tickets<br/>receipt verification, recovery]
    AP[Autopay v2<br/>vault router + executor]
    MCP[MCP tool server, stdio]
    DB[(SQLCipher databases<br/>OS keyring keys)]
  end
  subgraph Agents["agents/openai-sdk"]
    MIN[Minimal: builder + reviewer]
    PLN[Planned: planner + builder per stage + reviewer]
  end
  FWP[input_firewall/<br/>Python worker]
  RAG[fsm-scg/rag<br/>Solidity RAG service]
  FE <--> HTTP
  HTTP --> CHAT
  CHAT --> FWP
  CHAT --> MIN
  CHAT --> PLN
  MIN <--> MCP
  PLN <--> MCP
  MCP --> GATE
  MCP --> POL --> SIM
  MCP -.custom contracts.-> RAG
  EXE --> FE
  AP --> EXE
  GATE --- DB
  CHAT --- DB
```

| Package | Role |
|---|---|
| [`core/`](core/) | API and WebSocket host, SIWE auth, encrypted databases, firewall bridge, reference gate, MCP tools, policy, simulator, execution, Autopay, smart contract pipeline |
| [`agents/openai-sdk/`](agents/openai-sdk/) | The two agent runtimes (minimal and planned), loaded in-process by core |
| [`frontend/`](frontend/) | React + Vite + wagmi UI: chat, activity, permissions, phonebook, settings, transaction review |
| [`input_firewall/`](input_firewall/) | Python four-stage input pipeline and encrypted placeholder vault, launched and owned by core |
| [`fsm-scg/rag/`](fsm-scg/rag/) | Solidity retrieval service (dense + hybrid BM25) for custom contract generation |
| [`testing/`](testing/) | End-to-end test harness: suites, Anvil per worker, telemetry-based evaluation, results export |
| [`contracts/`](contracts/) | JSON schemas shared across process boundaries |

---

### Key Highlights

| Category | Description |
|---|---|
| Input Firewall | Four local stages: canonicalisation and decoding, deterministic secret detection, **Gravitee BERT** entity masking, and **Horizon** prompt-injection classification. Runs on CPU with no external calls. |
| Placeholder-only AI | The model sees `<Placeholder_…>` tokens, never raw addresses, amounts or names. Tool outputs, including token balances, allowances, event amounts and storage values, are masked before they reach the model. |
| Two Agent Architectures | **Minimal** (one builder and a reviewer) and **Planned** (a planner, a builder per stage, and a reviewer). You can switch with one setting and compare them on the same test suites. |
| Independent Review | A fresh reviewer model checks every batch against the original request. Hidden-value conditions are checked with an exact calculator, so the reviewer never sees the numbers. |
| Deterministic Policy | Per-transaction, per-prompt, daily, monthly and gas limits, limits across wallets, allowed operations, and blocked contacts, all enforced in code. |
| Fork Simulation | Every batch is run on a private Anvil fork, with asset-difference reports, before anything is signed. |
| Self-Custody | **Manual approval** (the user signs every transaction) or **Autopay** (the user's own `AutopayVault` contract enforces hard limits on chain). |
| Smart Contract Mode | Generate (OpenZeppelin Wizard or the RAG pipeline), analyze, and deploy contracts. The source is compiled, tested and scanned, and the deployment is simulated and probed. |
| Transparency | Advanced mode shows every step: what the firewall sent, the planner's and builder's input and output, the reviewer's input and decision, tool calls, policy, simulation, and which external services each tool contacted. |
| Hardened Web Extraction | `extract` blocks private, loopback and metadata addresses (SSRF), pins DNS, re-checks redirects, and fails closed when the firewall can't scan the content. |
| Encrypted Storage | SQLCipher databases with keys in the operating system's keyring. Blocked messages are never stored raw. |
| Reproducible Testing | A test harness that works with either architecture, with Wilson confidence intervals, attribution of each failure to a component, and JSON, CSV and Markdown results. |

---

### 🔥 Input Firewall

Every typed prompt, attachment (PDF and image OCR), fetched web page and external tool output passes through the same pipeline:

| Stage | Job | Decides with |
|---|---|---|
| 1. Canonicalisation | Normalise Unicode, strip hidden characters, decode hex, base64, URL and HTML encodings | rules |
| 2. Secret detection | Seed phrases (30+ forms), private keys, keystore JSON, API tokens, passwords, the connected wallet's key material | rules |
| 3. Entity masking | Names, emails, phones, addresses, document numbers, ENS names, transaction hashes and amounts become placeholders | rules + **`gravitee-io/bert-small-pii-detection`** |
| 4. Injection detection | Score the masked text for prompt injection, with separate thresholds for user text and external text | **`Horizon-Labs/prompt-injection-guard-base`** |

Only ALLOW and SUSPICIOUS results commit placeholders to the encrypted vault. The models were chosen on a 40% dev split
and reported on a held-out 60% test split, using selection rules written before the results were known
([details](input_firewall/eval/result_final/README.md)).

<p align="center">
  <img src="input_firewall/eval/result_final/figures/classifier_roc_comparison.png" width="420" alt="Injection classifier ROC comparison">
  <img src="input_firewall/eval/result_final/figures/ner_model_comparison.png" width="420" alt="NER model comparison">
</p>

---

### 🤖 Agent Architectures

Both runtimes use the same tools, reference gate, policy, simulation and reviewer. Only how the work is organised differs.

| | **Minimal** (`npm run http:minimal`) | **Planned** (`npm run http:planned`) |
|---|---|---|
| Flow | One builder loop, then the reviewer | Planner → stages grouped by dependency → a builder per stage → the reviewer |
| Strength | Fewer model calls, one ticket per request, atomic all-or-none | Can act on *confirmed* results of earlier steps (e.g. "swap, then send what I received", using verified proceeds) |
| Off-topic and system questions | The builder answers without tools | The planner's `answer` mode skips the builder |
| Selection | `CHAT_AGENT_MODULE` in `core/.env` | same |

**MCP tools offered to the model:** `read_chain`, `lookup_token`, `get_abi`, `get_sol_code`, `fiat_fetch`, `build_txn`,
`build_smart_txn`, `swap_tokens`, `to_base_units`, `reference_calculator`, `resolve`, `extract`, `simulate_transaction`,
`simulation_result`, `execution_status`, `execution_transactions`. In Smart Contract Mode the model also gets
`build_standard_contract` and `build_custom_contract`. See [MCP_TOOLS_INDEX.md](MCP_TOOLS_INDEX.md).

---

### 🔐 Reference Gate and Privacy

- **Resolve on the way in, mask on the way out.** A tool receives real values only inside the host. Its output is
  masked against the vault before the model sees it.
- **Numbers from the chain stay hidden.** `read_chain` saves balances, allowances, transfer amounts, event-log amounts and
  storage values as exact `<Placeholder_NumberN>` references, with no precision loss.
- **Provenance.** Every placeholder records the tool and arguments that produced it, so the reviewer can check that "all
  my USDC" really came from `balanceOf(<ConnectedWallet>)` on USDC.
- **Exact arithmetic without disclosure.** `reference_calculator` and the reviewer's comparison tool evaluate
  expressions over hidden values and return only the result or `true`/`false`.
- **Untrusted content is data.** Attachments and fetched pages are scanned as `EXTERNAL` and labelled untrusted. They
  can never authorise a transaction.

### ✅ Reviewed Execution

The builder queues transactions; it doesn't send them. `simulate_transaction` runs policy and fork simulation, then the
intent reviewer. Only an approved batch becomes a **ticket** that the user signs or rejects in the transaction card.
Execution tickets use a claim, authorize and report protocol with receipt verification and crash recovery
([docs/execution.md](docs/execution.md)).

### ⚡ Autopay

The user deploys their own `AutopayVault` contract, funds it, and sets hard limits on chain. Core holds only a
gas-only executor key, which the vault allows to make bounded plain ETH and token transfers. Swaps, approvals, contract
calls and deployments always go to the user's wallet ([docs/spec/autopay.md](docs/spec/autopay.md)).

### 📜 Smart Contract Mode

Smart Contract Mode is switched on from the composer's Modes menu. It has three actions:

Messages and extracted attachment text in this mode pass through the prompt-injection check and reach the
planner/builder with their original names, addresses and amounts when allowed. Entity masking is skipped;
ordinary chat continues to use the full firewall. This behavior is separate
from `CONTRACT_LLM_REDACTION`, which controls additional stand-ins inside the contract-generation pipeline.

Contract-only deployment batches use the contract pipeline's validation report and skip the additional intent
reviewer agent. Simulation, policy checks, deployment confirmation and wallet approval still apply. Batches containing
ordinary transfers or calls alongside a contract deployment retain the independent reviewer.

- **Generate.** The request is mapped to the OpenZeppelin Wizard catalog, or to the custom RAG path.
- **Analyze.** Pasted code goes through a security check; the code is never sent to the AI.
- **Deploy.** The contract is compiled, gets a CREATE2 deploy plan, and is simulated with read-only intent probes
  before the user signs.

See [docs/smart-contracts.md](docs/smart-contracts.md).

### 🔍 Transparency ("Show steps")

With Advanced mode on, every reply has a step timeline showing:
- the sanitized prompt sent to the model;
- the planner's input and plan;
- the builder's input and output for each stage;
- every tool call with its masked arguments and result, and the external service it contacted;
- policy decisions and the simulation result;
- the reviewer's input packet and its decision;
- an authorization summary at the ticket.

Only redacted, placeholder text is shown.

---

## Tech Stack

| Layer | Technologies |
|---|---|
| Agents | OpenAI Agents SDK (`@openai/agents`), any OpenAI-compatible endpoint via `OPENAI_BASE_URL` |
| Tools | Model Context Protocol SDK (stdio server and client) |
| Input Firewall | Python, PyTorch (CPU), Horizon prompt-injection guard, Gravitee BERT-small-PII, Presidio |
| Chain | viem, wagmi, SIWE, Uniswap V3 (QuoterV2, SwapRouter02), Foundry Anvil |
| Backend | Node.js, Express, ws, zod, pino |
| Storage | SQLCipher (`better-sqlite3-multiple-ciphers`), OS keyring (`@napi-rs/keyring`) |
| Documents and Web | Tesseract and Poppler OCR, crawlee, Playwright, Mozilla Readability |
| Smart Contracts | OpenZeppelin Wizard, solc, Tree-sitter Solidity, Qwen3 embeddings, Pinecone, BM25 (RAG) |
| Frontend | React (TypeScript), Vite, Tailwind, lucide-react |
| Testing | node:test, vitest, a custom end-to-end harness (`testing/`), pytest |

---

## Setup and Run Instructions

### Quick start with Docker (recommended)

```bash
./start.sh
```

That is the only step. Open **http://localhost:8080**, connect your wallet on Sepolia, sign in, and add your own
API keys in **Settings → Developer → API keys**:
- OpenAI or a compatible model key (required to chat);
- optional: Pinecone, Etherscan, CoinGecko.

The app ships **no** keys. Your saved model key, model name, endpoint and selected API protocol are reused by
normal chat and the smart-contract pipeline (including RAG generation, repairs and generated tests).

**RPC settings.** In **Settings → Developer → Chain RPC**, select the network and save your endpoint.
The server verifies its chain ID before saving it in your encrypted database. It is used for chain reads,
swaps, deployment simulation and wallet receipt verification. **Use default** removes your override.
The wallet extension retains its own network settings; sign-in verification and background Autopay use
the deployment RPC configuration. RPC URLs may contain credentials and are never sent to the model or shown back.

**A model running on the Docker host.** Set `MODEL_HOST_ACCESS_ENABLED=true` in `docker/local.env`,
then recreate core with `docker compose up -d --force-recreate core`. In model settings, enter your model name
and a URL such as `http://localhost:11434/v1`. Core maps local model URLs to `host.docker.internal`,
which both core and RAG can reach. The model server must listen on an interface reachable from Docker;
a process bound exclusively to host `127.0.0.1` may need its listen address changed. Restrict access with
the host firewall. Without this opt-in, non-loopback HTTP model endpoints remain rejected.
See `docker/local.env.example` for overrides.

| | |
|---|---|
| Needs | Docker with Compose v2, an x86-64 machine with 8 GB RAM (16 GB recommended), and about 12 GB free disk for the first build (~9 GB when pulling the published images). No GPU, no Hugging Face account. See [Hardware Requirements and Resource Usage](#hardware-requirements-and-resource-usage). |
| Models | Prompt-injection, PII/NER and RAG embedding models are **baked into the images** at build time. |
| First start | Generates database/master keys in the core-only secrets volume and a service token in a separate volume mounted read-only by RAG; builds the Solidity corpus. |
| Later starts | Reuse everything, with no downloads. |
| Chain | Sepolia through a public, keyless RPC. Override any setting in `docker/local.env`. |
| Commands | `./start.sh` · `./start.sh logs` · `./start.sh status` · `./start.sh down` · `./start.sh reset` (deletes all data) |

**Containers.** Processes that talk over **stdio** (the MCP tool server, the Python input-firewall worker) or that
core spawns (anvil forks, `forge`, `tesseract`, headless Chromium) live in the **core** container with their parent.
Only HTTP services are separate:

| Service | Contents | Port |
|---|---|---|
| `web` | nginx with the built UI; proxies `/api` and `/api/ws` to core | **8080** (only public port) |
| `core` | HTTP/WS server, chat agent, MCP server, firewall worker, simulator, Autopay executor | internal |
| `rag` | Custom-contract generation, corpus, retrieval (index built in the user's own Pinecone account) | internal |

Each service has its own Dockerfile: `docker/core.Dockerfile`, `docker/rag.Dockerfile` and `docker/web.Dockerfile`.
They are all multi-stage, and the versions they share (Node, Python, torch, solc) are set once in
`docker-compose.yml`. The builds use CPU-only torch, production-only Node dependencies, and the headless Chromium
shell. The models are in their own layer, so a code change rebuilds only the source layer.

### Run the published images (no build)

The three images are also published to the private Docker Hub repository `official12/e2-wallet-agent`, with one tag per service
(`<version>-core`, `<version>-rag`, `<version>-web`). Pulling them skips the build entirely, and the models are
already inside. Your Docker Hub account needs access to the repository; log in with a **Read-only** access token.

```bash
git clone <repo-url> && cd E_2
docker login                                            # your Docker Hub account; password: your access token
docker compose -f docker-compose.hub.yml up -d
docker compose -f docker-compose.hub.yml logs -f        # first start: core loads the models, rag builds the corpus
```

To pin a release instead of `latest`, put `E2_VERSION=1.0.0` in a `.env` file next to the compose file.

Then open **http://localhost:8080** and continue as above. Only `docker-compose.hub.yml` and `docker/core.env` are
needed from the repository; `docker/local.env` overrides work the same way. The images are `linux/amd64`; Apple
Silicon runs them under emulation, which is noticeably slower.

| File | Use |
|---|---|
| `docker-compose.yml` / `./start.sh` | Build the images from source on your machine, then run them |
| `docker-compose.hub.yml` | Pull the published images and run them (no build sections) |

**Publishing a new version** (maintainers): build with `docker compose build`, then tag and push each image:

```bash
export E2_IMAGE=official12/e2-wallet-agent V=1.0.0
for s in core rag web; do
  docker tag e2/$s:latest $E2_IMAGE:$V-$s && docker push $E2_IMAGE:$V-$s
  docker tag e2/$s:latest $E2_IMAGE:latest-$s && docker push $E2_IMAGE:latest-$s
done
```

Images contain no keys or local state: `.env` files, `docker/local.env`, databases and key files are excluded by
`.dockerignore`, and every install generates its own database keys, master key and RAG token on first start.

### Manual setup (development)

### 1. Prerequisites

- Node.js **≥ 22.9** and Python **3.11 to 3.14**
- [Foundry](https://book.getfoundry.sh/) (`anvil` on `PATH`) for simulation
- Tesseract and Poppler (`tesseract`, `pdftoppm`) for attachment OCR
- A Linux or macOS keyring, which holds the database keys
- An API key for an OpenAI-compatible model provider

### 2. Clone the repository

```bash
git clone <repo-url>
cd E_2
```

### 3. Environment variables

Each package has its own `.env.example`. Copy it to `.env` and fill it in, and never commit `.env` files.

Keep host development and Docker configuration separate:

| Run mode | Configuration | Storage |
|---|---|---|
| Local (`core/npm run http:planned` or `http:minimal`) | `core/.env`; frontend uses `frontend/.env` | Local `core/data/` databases and OS keyring by default |
| Docker (`docker compose up -d --build`) | `docker/core.env`, with optional overrides in `docker/local.env` | Docker data and secrets volumes |

Docker excludes package `.env` files from its images. Do not copy `docker/core.env` over `core/.env`: container paths such as `/run/e2-secrets`, `/app/input_firewall`, and the hostname `rag` are specific to Docker. Local development uses `DB_KEY_BACKEND=os-keyring`, `AUTOPAY_MASTER_KEY_BACKEND=os-keyring`, a local firewall Python executable, and `RAG_SERVICE_URL=http://127.0.0.1:8765`. On Linux the firewall executable is `input_firewall/.venv/bin/python`; set `SIMULATOR_ANVIL_BIN` to the absolute path of your installed Foundry Anvil.

Keep existing encrypted databases with their original keys and keyring service names. Switching run modes does not migrate databases or saved API keys. The two frontends use different origins: local Vite uses `http://localhost:5173`, while Docker uses `http://localhost:8080` by default.

```bash
cp agents/openai-sdk/.env.example agents/openai-sdk/.env
cp core/.env.example core/.env
cp frontend/.env.example frontend/.env
```

#### Model provider (`agents/openai-sdk/.env`)

```bash
OPENAI_API_KEY="sk-xxxx"
OPENAI_MODEL="<model-name>"
OPENAI_BASE_URL=""            # optional: any OpenAI-compatible endpoint or local gateway
```

#### Chain, auth and simulation (`core/.env`)

```bash
HTTP_ALLOWED_ORIGINS=http://localhost:5173
AUTH_SIWE_DOMAIN=localhost:5173
AUTH_CHAIN_IDS=11155111,31337
AUTH_RPC_URL=https://<sepolia-rpc>
SEPOLIA_RPC_URL=https://<sepolia-rpc>

SIMULATOR_ENABLED=true
SIMULATOR_FORK_URL=https://<sepolia-rpc>

ETHERSCAN_API_KEY=<key>        # get_abi / get_sol_code (https://etherscan.io/myapikey)
CHAT_AGENT_MODULE=../agents/openai-sdk/src/planned/chat-runtime.ts   # default; or the minimal runtime
AUTOPAY_ENABLED=false
```

#### Smart Contract Mode (optional, `core/.env`)

```bash
CONTRACT_LLM_BASE_URL=
CONTRACT_LLM_API_KEY=
CONTRACT_LLM_MODEL=
RAG_SERVICE_URL=http://127.0.0.1:8765
RAG_SERVICE_TOKEN=
```

#### Frontend (`frontend/.env`)

```bash
VITE_API_URL=
API_PROXY_TARGET=http://127.0.0.1:8787
VITE_CHAIN_IDS=11155111
```

> Never put secrets in `VITE_*` variables: Vite inlines them into the public bundle.

### 4. Install the input firewall (once)

```bash
cd input_firewall
python3 -m venv .venv
.venv/bin/python -m pip install 'torch==2.15.0' --index-url https://download.pytorch.org/whl/cpu
.venv/bin/python -m pip install -e .
cd ..
```

The first core start downloads the firewall models (`FIREWALL_AUTO_DOWNLOAD_MODEL`) and can take a few minutes.
`/health/ready` reports when it's ready.

### 5. Install and start core with one agent runtime

```bash
cd agents/openai-sdk && npm install && cd ../..
cd core && npm install

npm run http:minimal      # minimal: one builder + reviewer
# or
npm run http:planned      # planned: planner + builder per stage + reviewer
```

The backend runs on **http://127.0.0.1:8787**.

### 6. Start the frontend (second terminal)

```bash
cd frontend
npm install
npm run dev
```

Open **http://localhost:5173**, connect a wallet and sign in with Ethereum (SIWE).

### 7. Optional: Solidity RAG service (custom contracts)

See [fsm-scg/rag/README.md](fsm-scg/rag/README.md). It's an isolated `uv` project serving on `RAG_SERVICE_URL`.

### 8. Checks

```bash
cd core && npm run typecheck && npm test
cd agents/openai-sdk && npm run typecheck && npm run test:minimal && npm run test:planned
cd frontend && npm run typecheck && npm run lint && npm test
cd testing && npm run test:unit
```

---

## Frontend Pages

[![Chat](https://img.shields.io/badge/Page-Chat-7c3aed?style=for-the-badge)](#frontend-pages)
[![Activity](https://img.shields.io/badge/Page-Activity-4f46e5?style=for-the-badge)](#frontend-pages)
[![Permissions](https://img.shields.io/badge/Page-Permissions-6d28d9?style=for-the-badge)](#frontend-pages)
[![Phonebook](https://img.shields.io/badge/Page-Phonebook-2563eb?style=for-the-badge)](#frontend-pages)
[![Settings](https://img.shields.io/badge/Page-Settings-8b5cf6?style=for-the-badge)](#frontend-pages)

| Page | Description |
|---|---|
| **Chat** | Natural-language wallet assistant with attachments (images and PDFs). The Modes menu chooses **Manual approval** or **Autopay** and switches **Smart Contract Mode** on or off; the active modes show in the top-right corner. Transaction cards let you review, sign or reject. |
| **Activity** | History and live execution of every ticket, with simulation results and on-chain receipts. |
| **Permissions** | Policy editor (spending limits, allowed operations and chains, gas caps) and token-approval revocation. |
| **Phonebook** | Saved contacts, resolved by name, and blocked addresses. |
| **Settings** | Account, Autopay vault setup, top-up and soft limits, and Advanced mode ("Show steps"). |

---

## Performance Metrics

These are the measured results for the input firewall in its final configuration, on the held-out test split, on CPU
only (Intel i5-13420H). The full report is in
[input_firewall/eval/result_final/README.md](input_firewall/eval/result_final/README.md).

| Metric | Result |
|---|---|
| Injection classifier AUC (user / external / public benchmarks) | 0.92 / 0.97 / 0.97 |
| Benign typed requests passed | **100%** (567 cases) |
| Indirect injection in documents blocked | **93%** |
| Secrets stopped (seed phrases, keys, passwords) | **97%** |
| Names leaked to the agent | **5.5%** |
| Emails, phones, addresses, IBAN, card, PAN/Aadhaar leaked | **0%** |
| Sensitive data in logs | **0 hits** (8.0 MB scanned) |
| Latency, typed prompt < 1 KB | median **136 ms**, p95 257 ms |
| Firewall peak RAM | 2.0 GB |

The end-to-end agent suites (`testing/`) compare the minimal and planned architectures on the same cases, model and
fork block. Their results are exported to `tests/results.{json,csv,md}` when they run.

---

## Hardware Requirements and Resource Usage

### Hardware requirements

| | Minimum | Recommended | Basis |
|---|---|---|---|
| CPU | 4 cores, x86-64 | 8+ threads | Firewall evaluation ran on an Intel i5-13420H (4 threads); the full stack was measured on an AMD Ryzen 7 7445HS (12 threads) |
| RAM | 8 GB | 16 GB | Measured peak of ~4.5 GB across all containers, plus the OS, browser and Anvil forks |
| GPU | Not needed | — | All models run on CPU (CPU build of PyTorch) |
| Disk, building | ~12 GB | 20 GB | 8.8 GB of images plus build cache |
| Disk, pulling | ~9 GB | 15 GB | Images only |
| Network | Needed at first start | — | Image build or pull, Solidity corpus download, Sepolia RPC |
| Architecture | `linux/amd64` | — | Apple Silicon runs it under emulation; give Docker Desktop at least 6 GB of RAM |

### Measured resource usage (Docker, all services)

| Container | Idle RAM | Peak RAM | Idle CPU | Image size |
|---|---|---|---|---|
| core | 2.05 GB | 3.43 GB | ~4 % | 6.32 GB |
| rag | 420 MB | 1.06 GB | ~0 % | 2.39 GB |
| web | 11 MB | 21 MB | ~0 % | 94 MB |
| **Total** | **~2.5 GB** | **~4.5 GB** | | **8.8 GB** |

Peaks are each container's cgroup `memory.peak` after about two hours of use. Data volumes on a fresh install total
about 50 MB. The baked-in models take 1.3 GB in core (Horizon 1.23 GB, Gravitee BERT 114 MB) and 419 MB in rag
(`bge-base-en-v1.5`).

Inside core, at idle:

| Process | RAM |
|---|---|
| Firewall model processes (2 copies, ~620 MB each) | 1.24 GB |
| Chat agent (Node) | 324 MB |
| MCP tool server (Node) | 240 MB |
| Firewall worker processes (2 copies) | 260 MB |

The firewall currently runs twice inside core, so about 1.2 GB holds a second copy of the same models. Sharing one
worker would cut core's idle RAM to about 1.3 GB.

### Compute budget

| Item | Value |
|---|---|
| LLM inference | Not run locally: each user's own API key and provider, no team-held keys or servers |
| Tokens per request | ~20k; hard caps of 100k per turn, 300k per planned workflow, 20k for the planner |
| Agent latency (end-to-end harness) | median 16.2 s (minimal) / 28.4 s (planned) |
| Firewall latency | typed prompt < 1 KB: median 136 ms in the evaluation run above, 62.6 ms in the dedicated latency benchmark (`latency_bench.json`); documents 4–12 KB / > 12 KB: median 1.98 s / 8.92 s |
| Firewall model load | ~10 s (BERT 3.21 s, Horizon 6.67 s) |
| Simulation | one Anvil fork per request, at most 4 concurrent (`SIMULATOR_MAX_SESSIONS`) |
| Firewall evaluation (reproduction) | ≈ 1.5 h CPU for the final pair ([RUNBOOK](input_firewall/eval/RUNBOOK.md)) |

Not yet measured: RAM per Anvil fork, wall-clock time of the full 305-case end-to-end run, and hardware for a local
model served through Ollama (that depends on the model chosen).

---

## Security Model

### 1. Defence in Depth
- The firewall runs before any model, and blocked input never reaches a model or a tool.
- Placeholders are scoped per user and per chat session, and forged or cross-session references are rejected.
- Deterministic policy, simulation and an independent reviewer all sit between the model and the wallet.

### 2. The Model Never Holds Authority
- The model can't sign, can't bypass review, and can't hand calldata to the wallet directly.
- Only the user's own words authorize a send. Attachments, web pages and chat history are context, not permission.

### 3. Fail-Closed Behaviour
- `extract` withholds content when the firewall scan fails or the caller has no identity.
- Unverifiable non-gas conditions make the reviewer return `cannot_proceed`.
- Oversized or malformed input is rejected cleanly.

### 4. SSRF-Hardened Web Extraction
- Only public unicast addresses are fetched, with DNS pinned at connect time.
- Every redirect hop is checked again.
- Sub-requests in the headless browser are intercepted, and responses served from internal addresses are discarded.

### 5. Encrypted, Minimal Storage
- SQLCipher databases with keys in the OS keyring.
- Blocked messages are withheld from history, and logs are redacted.

### Known Limitations
- This is a hackathon prototype. See [docs/SECURITY_ANALYSIS.md](docs/SECURITY_ANALYSIS.md).
- A condition such as "only if my balance is above 5 ETH" is checked when the transaction is built, not again when it executes.
- Autopay pays only plain transfers, so contract deployments still need Manual approval.
- Direct prompt injection typed by the user is caught only partly by the classifier (40% blocked, 61% blocked or warned). The policy, simulation and review layers are the backstop.

---

## Future Improvements

### 1. Execution-Time Conditions
Re-check conditions such as balances and prices at signing time, inside the simulation step or with a contract-side guard.

### 2. Adaptive Architecture
Run the minimal runtime by default and call the planner only for requests whose steps depend on each other, chosen with
data from the architecture comparison.

### 3. Mixed Approval Routing
While Autopay is on, send contract calls and deployments to the user's wallet automatically instead of refusing them.

### 4. Stronger Injection Defence for Typed Prompts
Combine the classifier with structural checks, and widen the evaluation corpus for direct attacks.

### 5. Unit-Aware Provenance
Attach the token and decimals to every on-chain read, so the reviewer can compare amounts across assets without inferring units.

---

## Components Used vs Built

| Existing open-source component | Used for |
|---|---|
| Horizon prompt-injection guard, Gravitee BERT-small-PII (Hugging Face, PyTorch CPU), Presidio | Firewall stages 3 and 4 |
| OpenAI Agents SDK, MCP SDK | Agent loops, tool server and client |
| viem, wagmi, Foundry Anvil, Uniswap V3 | Chain I/O, wallet signing, fork simulation, swaps |
| SQLCipher, OS keyring | Encrypted databases |
| Tesseract, Poppler, crawlee, Playwright, Readability | OCR and web extraction |
| OpenZeppelin Wizard, solc | Standard contract generation and compilation |
| Express, ws, zod, pino, React, Vite, Tailwind, vitest | Server, validation, logging, UI, build and tests |

| Built by the team |
|---|
| Firewall pipeline: canonicalisation and decoding, secret and seed-phrase rules, entity placeholders, encrypted vault with an IPC commit protocol |
| Reference gate: scoped placeholder resolution, output masking, provenance, exact hidden-value arithmetic |
| Minimal and planned runtimes on shared startup, host-owned queue, fresh intent reviewer |
| MCP tool suite, deterministic policy engine, orchestrator, fork-session simulator |
| Execution tickets with receipt verification and recovery; Autopay v2 (`AutopayVault` + executor) |
| Smart Contract Mode pipeline (catalog, routing, intent checks, probes) and the Solidity RAG service |
| SSRF-hardened `extract`; architecture-neutral telemetry and test harness |
| Frontend: chat with Modes menu, execution controller, trace timeline, permissions, phonebook, Autopay |

---

## Documentation

- [System specification](SYSTEM_SPECIFICATION.md): architecture, trust boundaries, full documentation index
- [Specs](docs/spec/): agents, planner runtime, reviewer, firewall, MCP and tools, policy, simulator, execution, Autopay, frontend
- [Smart contracts](docs/smart-contracts.md) · [Security analysis](docs/SECURITY_ANALYSIS.md) · [Implementation handover](docs/implementation-handover.md)
- [Input firewall](input_firewall/README.md) · [Firewall evaluation](input_firewall/eval/result_final/README.md)
- [Agents](agents/openai-sdk/README.md) · [Frontend](frontend/README.md) · [MCP tools index](MCP_TOOLS_INDEX.md)

## References

* [Ethereum Foundation problem statement](docs/Ethereum_Foundation.md)
* [OpenAI Agents SDK](https://openai.github.io/openai-agents-js/)
* [Model Context Protocol](https://modelcontextprotocol.io/)
* [Horizon prompt-injection guard](https://huggingface.co/Horizon-Labs/prompt-injection-guard-base)
* [Gravitee BERT-small-PII](https://huggingface.co/gravitee-io/bert-small-pii-detection)
* [Microsoft Presidio](https://microsoft.github.io/presidio/)
* [viem](https://viem.sh/) · [wagmi](https://wagmi.sh/) · [Sign-In with Ethereum (EIP-4361)](https://eips.ethereum.org/EIPS/eip-4361)
* [Foundry Anvil](https://book.getfoundry.sh/anvil/)
* [Uniswap V3](https://docs.uniswap.org/contracts/v3/overview)
* [OpenZeppelin Contracts Wizard](https://wizard.openzeppelin.com/)
* [SQLCipher](https://www.zetetic.net/sqlcipher/)
* [OWASP Server-Side Request Forgery Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)
