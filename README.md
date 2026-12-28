<!-- Top banner -->
<div align="center">

<img src="assets/sanctum-logo.png" alt="Sanctum Logo" width="120" />

<h1>Sanctum: Secure AI Access Layer for Ethereum Wallets</h1>

<p>
A local, defence-in-depth layer between an <b>AI model</b> and your <b>Ethereum wallet</b>: an
<b>input firewall</b> that keeps secrets and personal data away from the model, <b>placeholder-only tool I/O</b>,
<b>two selectable agent architectures</b>, a <b>deterministic policy engine</b>, <b>fork simulation</b>,
an <b>independent intent reviewer</b> and <b>self-custodial signing</b>. The model proposes; the user decides.
</p>

<p>
<a href="#system-overview"><img src="https://img.shields.io/badge/OVERVIEW-7c3aed?style=for-the-badge&logo=readme&logoColor=white" alt="Overview"></a>
<a href="#system-architecture"><img src="https://img.shields.io/badge/ARCHITECTURE-4c1d95?style=for-the-badge" alt="Architecture"></a>
<a href="#key-highlights"><img src="https://img.shields.io/badge/FEATURES-a855f7?style=for-the-badge" alt="Features"></a>
<a href="#novelties"><img src="https://img.shields.io/badge/NOVELTIES-8b5cf6?style=for-the-badge" alt="Novelties"></a>
<a href="#setup-and-run-instructions"><img src="https://img.shields.io/badge/SETUP-6d28d9?style=for-the-badge" alt="Setup"></a>
<a href="#hardware-requirements-and-resource-usage"><img src="https://img.shields.io/badge/RESOURCES-5b21b6?style=for-the-badge" alt="Resources"></a>
</p>

<p>
<img src="https://img.shields.io/badge/Ethereum-Sepolia-3C3C3D?logo=ethereum&logoColor=white" alt="Ethereum Sepolia">
<img src="https://img.shields.io/badge/Node.js-%E2%89%A522.9-339933?logo=nodedotjs&logoColor=white" alt="Node.js">
<img src="https://img.shields.io/badge/Python-3.11--3.14-3776AB?logo=python&logoColor=white" alt="Python">
<img src="https://img.shields.io/badge/React-Vite-61DAFB?logo=react&logoColor=black" alt="React">
<img src="https://img.shields.io/badge/Foundry-Anvil-F05032" alt="Foundry Anvil">
<img src="https://img.shields.io/badge/MCP-tools-000000" alt="MCP">
<img src="https://img.shields.io/badge/Android-Kotlin-3DDC84?logo=android&logoColor=white" alt="Android">
</p>



<a href="docs/components.md">Components</a> · <a href="docs/failure_analysis.md">Failure analysis</a> · <a href="testing/results.md">Test results</a> · <a href="#setup-and-run-instructions">Setup summary</a></sub>

</div>

---

## System Overview

Sanctum lets a user manage an Ethereum wallet in plain language: check balances, send ETH and tokens, swap on
Uniswap V3, manage approvals, call contracts, and generate, analyze and deploy smart contracts. It never hands the AI
model the keys, the secrets or the final say.

Chat messages pass through a **local input firewall** before any model sees them: secrets are blocked, and addresses,
names, amounts and other personal data become **placeholders** such as `<Placeholder_Public_address1>`. Tools resolve
placeholders inside the host and mask their outputs again, so real values never reach the model. Every transaction
the agent builds is checked by a **deterministic policy engine**, **simulated on a private Anvil fork** and compared
with the user's request by a **fresh, independent reviewer**. Only then does the **user's own wallet** sign it, or,
with Autopay, the user's own on-chain vault pays it within limits the contract enforces. Core then **verifies the
result on chain**.

**Results.** On 310 end-to-end cases (18 suites, local mainnet fork) the planner architecture passes **269 (86.8%)**
and the single agent **257 (82.9%)** ([testing/results.md](testing/results.md)). The firewall passes **100%** of benign
typed requests, blocks **93%** of indirect injection in documents and stops **97%** of secrets
([Performance Metrics](#performance-metrics)).

## Request Flow

A request moves through the layers in order. Each layer can stop it, and the trace records which one did.

<p align="center"><img src="diagram/assets/Information_Flow.jpeg" width="720" alt="Information flow"></p>

1. **Firewall.** Canonicalise and decode, detect secrets, mask entities, score prompt injection. Blocked input reaches
   no model and no tool.
2. **Agent.** The selected runtime calls MCP tools with placeholders; the *reference gate* resolves them in the host
   and masks every output.
3. **Queue.** Builders (`build_txn`, `build_smart_txn`, `swap_tokens`) add transactions to a host-owned queue; the
   model never hands calldata to the wallet.
4. **Policy and simulation.** Limits, blocked contacts and allowed operations are checked in code, then the batch runs
   on a private fork and the asset changes are reported.
5. **Review.** A new reviewer model, without the builder's reasoning, compares what was built with what was asked:
   approve, rebuild or refuse.
6. **Execution.** The user signs in their wallet (or Autopay pays a plain transfer), and core verifies the receipts.

## System Architecture

Core is a Node.js host that owns everything with authority: the HTTP/WebSocket API, the encrypted databases, the
firewall worker, the MCP tool server, policy, simulation, execution and Autopay. The agent runtimes run inside core
but only see placeholders and can only queue transactions. Separate HTTP services are the UI (`web`) and the
Solidity RAG service (`rag`). The Android client is a separate, self-contained implementation of the same layer.

<p align="center"><img src="diagram/assets/System_Architecture.jpeg" width="760" alt="System architecture"></p>

| Package | Role |
|---|---|
| [`core/`](core/) | API and WebSocket host, SIWE auth, encrypted databases, firewall bridge, reference gate, MCP tools, policy, simulator, execution, Autopay, smart contract pipeline |
| [`agents/openai-sdk/`](agents/openai-sdk/) | The two agent runtimes (minimal and planned), loaded in-process by core |
| [`frontend/`](frontend/) | React + Vite + wagmi UI: chat, activity, permissions, phonebook, settings, transaction review |
| [`input_firewall/`](input_firewall/) | Python four-stage input pipeline and encrypted placeholder vault, launched and owned by core |
| [`fsm-scg/rag/`](fsm-scg/rag/) | Solidity retrieval service (dense + BM25 hybrid) for custom contract generation |
| [`android/`](android/) | Agent Wallet, the on-device Android client: a standalone Gradle project ([components Part II](docs/components.md#part-ii--mobile-client)) |
| [`contracts/`](contracts/) | JSON schemas shared across process boundaries |
| [`docker/`](docker/), `docker-compose*.yml`, `start.sh` | Dockerfiles, container configuration, one-command start |
| [`testing/`](testing/) | End-to-end test harness, 18 suites and the results |

---

### Key Highlights

| Category | Description |
|---|---|
| Input Firewall | Four local CPU stages: decoding, secret rules, **Gravitee BERT** entity masking, **Horizon** injection scoring. No external calls. |
| Placeholders for the LLM | The model sees `<Placeholder_…>` tokens only; tool outputs (balances, allowances, event amounts, storage) are masked too. |
| Two Agent Architectures | **Minimal** (builder + reviewer) and **Planned** (planner + builder per stage + reviewer), switchable with one setting. |
| Independent Review | A fresh reviewer checks every batch against the request; hidden-value conditions use an exact calculator. |
| Deterministic Policy | Per-transaction, per-prompt, daily, monthly and gas limits, allowed operations and blocked contacts, in code. |
| Fork Simulation | Every batch runs on a private Anvil fork with asset-difference reports before anything is signed. |
| Self-Custody | **Manual approval** (user signs each transaction) or **Autopay** (user's own `AutopayVault` with on-chain limits). |
| Smart Contract Mode | Generate (OpenZeppelin Wizard or RAG), analyze and deploy; compiled, tested, scanned, simulated and probed. |
| Mobile Client | Firewall models, agent, policy, REVM simulation and `solc` on the phone; under 250 MB. |
| Transparency | "Show steps" timeline: sanitized prompt, plans, tool calls, policy, simulation, reviewer decision. |
| Hardened Web Extraction | `extract` blocks private and metadata addresses, pins DNS, re-checks redirects, fails closed. |
| Encrypted Storage | SQLCipher databases, keys in the OS keyring; blocked messages are never stored raw. |
| Reproducible Testing | Architecture-neutral harness with per-case evidence and JSON, CSV and Markdown results. |

---

### Input Firewall

Every typed prompt, attachment (PDF and image OCR), fetched web page and external tool output passes the same
pipeline ([components.md §2](docs/components.md#2-input-firewall)).

<p align="center"><img src="diagram/assets/Input_Firewall.jpeg" width="720" alt="Input firewall pipeline"></p>

| Stage | Job | Decides with |
|---|---|---|
| 1. Canonicalisation | Normalise Unicode, strip hidden characters, decode hex, base64, URL and HTML | rules |
| 2. Secret detection | Seed phrases (30+ forms), private keys, keystore JSON, API tokens, passwords | rules |
| 3. Entity masking | Names, emails, phones, addresses, document numbers, ENS names, hashes and amounts → placeholders | rules + `gravitee-io/bert-small-pii-detection` |
| 4. Injection detection | Score masked text, separate thresholds for user and external text | `Horizon-Labs/prompt-injection-guard-base` |

Only ALLOW and SUSPICIOUS results commit placeholders to the encrypted vault. Models were chosen on a 40% dev split and
reported on a held-out 60% test split with rules fixed in advance ([evaluation](input_firewall/eval/result_final/README.md)).

<p align="center">
  <img src="input_firewall/eval/result_final/figures/classifier_roc_comparison.png" width="420" alt="Injection classifier ROC comparison">
  <img src="input_firewall/eval/result_final/figures/ner_model_comparison.png" width="420" alt="NER model comparison">
</p>

### Agent Architectures

Both runtimes share the tools, reference gate, policy, simulation and reviewer; only the organisation of work differs
([components.md §3](docs/components.md#3-agentic-framework-and-orchestration)).

| | **Minimal** (`npm run http:minimal`) | **Planned** (`npm run http:planned`, default) |
|---|---|---|
| Flow | One builder loop, then the reviewer | Planner → dependency stages → builder per stage → reviewer |
| Strength | Fewer model calls; one atomic ticket per request | Acts on *confirmed* earlier results ("swap, then send what I received") |
| Off-topic questions | Builder answers without tools | Planner's `answer` mode skips the builder |
| Selection | `CHAT_AGENT_MODULE` in `core/.env` | same |

**MCP tools:** `read_chain`, `lookup_token`, `get_abi`, `get_sol_code`, `fiat_fetch`, `build_txn`, `build_smart_txn`,
`swap_tokens`, `to_base_units`, `reference_calculator`, `resolve`, `extract`, `simulate_transaction`,
`simulation_result`, `execution_status`, `execution_transactions`, plus `build_standard_contract` and
`build_custom_contract` in Smart Contract Mode ([components.md §4](docs/components.md#4-mcp-tools-and-ethereum-interaction)).

### Reference Gate and Privacy

- **Resolve in, mask out.** Real values exist only inside the host; every tool output is masked against the vault.
- **Chain numbers stay hidden.** Balances, allowances, transfer and event amounts and storage values become exact
  `<Placeholder_NumberN>` references.
- **Provenance and exact arithmetic.** Each placeholder records the tool call that produced it; `reference_calculator`
  computes over hidden values and returns only a reference or `true`/`false`.
- **Untrusted content is data.** Attachments and web pages are scanned as `EXTERNAL` and can never authorise a send.

### Policy, Simulation and Reviewed Execution

<p align="center"><img src="diagram/assets/Anvil_Based_Simulator.jpeg" width="720" alt="Anvil-based simulator"></p>

Builders only queue. `simulate_transaction` runs the policy engine and a private Anvil fork session, then the intent
reviewer. An approved batch becomes a **ticket** the user signs or rejects; tickets use a claim, authorize and report
protocol with receipt verification and crash recovery
([components.md §5](docs/components.md#5-policy-engine-transaction-simulator-orchestrator-and-execution-verification)).

### Smart Contract Mode

Switched on from the composer's Modes menu, with three actions ([components.md §7](docs/components.md#7-smart-contract-generation-and-deployment)):

- **Generate.** OpenZeppelin Wizard for standard contracts, the RAG pipeline for custom logic ([Novelty 2](#2-smart-contract-generation-deterministic-openzeppelin-and-ast-aware-rag)).
- **Analyze.** Pasted code gets a security check and is never sent to the AI.
- **Deploy.** Compile, CREATE2 deploy plan, fork simulation with read-only intent probes, then the user signs.

In this mode messages pass the injection check but not entity masking (contracts need real names and addresses);
contract-only deployment batches use the pipeline's validation report instead of the intent reviewer, while policy,
simulation and wallet approval still apply.

### Testing Framework

<p align="center"><img src="diagram/assets/Test_Framework.jpeg" width="720" alt="End-to-end test framework"></p>

The harness ([`testing/`](testing/)) runs 310 cases in 18 suites against the real system: each worker has its own copy
of core and the agent, its own Anvil mainnet fork and databases. Checks cover outcome, exact transactions, tool calls,
redaction and state, and missing evidence is reported as inconclusive, never as passed
([components.md §10](docs/components.md#10-testing-framework-test-suites-and-results)).

---

## Novelties

### 1. Autopay with Two-Layer (Hard and Soft) Policies

Autopay lets the agent pay **without asking the user to sign each payment**, while never holding the user's funds or keys.
The user deploys their own `AutopayVault` contract, funds it, and authorises a **gas-only executor key** held by core.
That key can only make bounded plain ETH and ERC-20 transfers through the vault. Swaps, approvals, contract calls and
deployments always go back to the user's wallet for manual approval.

The novelty is that every Autopay payment is governed by **two policy layers**, one on chain and one local:

- **Hard policy (on chain, gas, maximum security).** Stored in the user's `AutopayVault` and checked by the contract on
  **every** payment (`executeAutopay`). Only the owner's wallet can change it, and every change is an on-chain
  transaction that costs gas. Even a fully compromised host, model or executor key cannot get past it. This is the
  security boundary.
- **Soft policy (local, no gas, instant).** Stored in core's encrypted local database and checked **before preparation
  and again just before sending** a payment. It can be changed instantly and **for free (no gas)**, so the user can
  tighten Autopay on the fly (pause it, shorten expiry, lower a limit, drop a recipient) without an on-chain transaction.

| Hard policy (on chain) | Soft policy (local) |
|---|---|
| Authorized executor | — |
| Active state and expiry | Local payment pause and equal or earlier expiry |
| Recipient allowlist | Equal or narrower allowlist |
| Per-transaction and period limits | Equal or lower spending limits |
| Minimum payment interval | Equal or longer interval |
| Enabled assets and sufficient balance | Equal or narrower set of enabled assets |

| | Hard policy | Soft policy |
|---|---|---|
| Where it lives | `AutopayVault` contract | Local SQLCipher database |
| Who can change it | Owner's wallet only | The user, from the Autopay page |
| Cost to change | **Gas** (on-chain transaction) | **No gas** (instant, local) |
| Enforced by | The EVM, on every payment | Core, before preparation and before sending |
| Trade-off | Slower and costs gas, in exchange for **trustless, tamper-proof security** | Free and instant, but only ever **tightens** the hard policy |

**The soft policy must always remain a subset of the on-chain permissions:** caps ≤ hard caps, expiry ≤ hard expiry,
interval ≥ hard interval, recipients ⊆ hard allowlist, assets ⊆ enabled assets (`core/src/autopay/autopay.policy.ts`).
It can tighten what the contract allows, but never loosen it. When on-chain restrictions are reduced, the application
adjusts the corresponding local policy automatically and records the change. The result is a payment system with
the **convenience of a local rule engine** and the **guarantees of a smart contract**.

### 2. Smart Contract Generation: Deterministic OpenZeppelin and AST-Aware RAG

Users describe a contract in plain language, and Sanctum generates, compiles, tests, scans, simulates and deploys it.
A router (`core/src/contracts/route.ts`) picks one of two generation paths:

**a) OpenZeppelin Wizard path: deterministic contracts.**
Standard requests (ERC-20, ERC-721, ERC-1155, Governor, and generic access-controlled, pausable or upgradeable contracts
with UUPS or transparent proxies) are mapped through a strict zod spec onto the **OpenZeppelin Contracts Wizard** catalog
(`core/src/contracts/catalog.ts`). The model only picks features; the Solidity itself is produced by the Wizard, so the
same request always yields the **same audited, deterministic source code**, with no LLM-written Solidity at all. If the
request contains anything the catalog cannot express, the leftover requirements override the choice and the request is
sent to the RAG path instead.

**b) RAG path: retrieval-augmented custom contracts.**
Requests that need custom logic go to the Solidity RAG service (`fsm-scg/rag/`). It retrieves relevant Solidity and
OpenZeppelin context, generates the contract with the user's own model, then compiles it with the pinned `solc` 0.8.28
against OpenZeppelin 5.7.0, repairs compile errors, scans it (static rules + Slither), and generates and runs Foundry
tests from the requirements.

**c) Intent Checking:** 
Verifies compiled-code behaviour against the user's original verbatim-quoted requirements using a source-blind test suite and requirement-to-function mapping, catching mismatches to enforce the fact that a secure contract doesn't mean it is in accordance with what the user asked.
Bounded Intent-Guarded Repair Loop: Iteratively fixes compiler and Slither High/Medium findings in bounded rounds while enforcing an intent guard that blocks any repair from dropping or weakening user requirements.

**How AST retrieval is used.** Instead of cutting source files into fixed-size text windows, the corpus is chunked
along the **Tree-sitter Solidity syntax tree** (`fsm-scg/rag/solidity_rag/solidity_ast.py`):

- Each retrieval unit is **one complete AST declaration**: a function, modifier, constructor, state variable, event,
  error, struct or enum, carrying its enclosing contract, interface or library as context.
- A declaration is **never cut in the middle** to meet a token budget, so the model always sees syntactically whole,
  compilable examples rather than broken fragments.
- These chunks are embedded with `BAAI/bge-base-en-v1.5` into the user's own Pinecone index and retrieved with a
  **hybrid** search: dense vectors and BM25 fused with Reciprocal Rank Fusion (k = 60), top 5, within a 6,000-token
  budget.
- The same AST parser powers the **requirement-mapping gate**: it lists every declared member of the generated contract
  (functions of any visibility, modifiers, state variables, events) so each user requirement can be checked against
  what was actually implemented.

Both paths finish the same way: compile, CREATE2 deploy plan, fork simulation with read-only intent probes, and user
signature.

### 3. Sanctum Mobile: The Secure Wallet Agent in Your Pocket

A desktop-only setup is not convenient to use everywhere, so we built a **pocket-sized, compact and fully self-contained
mobile application**. It brings Sanctum's defence-in-depth wallet agent to the user's phone: lightweight, portable and
always at hand, without giving up the security guarantees of the full system.

What makes it remarkable is how much runs **on the device itself**:

- **OpenZeppelin Contracts** and the **`solc` Solidity compiler** are packed into the app, so smart contracts can be
  generated and compiled locally on the phone.
- The **input firewall models** run on device, so secrets and personal data never leave the phone before masking:
  - **`gravitee-io/bert-small-pii-detection`** for PII detection and entity masking;
  - **`protectai/deberta-v3-small-prompt-injection-v2`** for prompt-injection detection.

Despite carrying a compiler, a contract library and two transformer models, the entire application stays **under
250 MB**: a sleek, efficient and truly portable security layer for Ethereum wallets.

---

## Tech Stack

| Layer | Technologies |
|---|---|
| Agents | OpenAI Agents SDK (`@openai/agents`), any OpenAI-compatible endpoint via `OPENAI_BASE_URL` |
| Tools | Model Context Protocol SDK (stdio server and client) |
| Input Firewall | Python, PyTorch (CPU), Horizon prompt-injection guard, Gravitee BERT-small-PII, Presidio, spaCy |
| Chain | viem, wagmi, SIWE, Uniswap V3 (QuoterV2, SwapRouter02), Foundry Anvil |
| Backend | Node.js, Express, ws, zod, pino |
| Storage | SQLCipher (`better-sqlite3-multiple-ciphers`), OS keyring (`@napi-rs/keyring`) |
| Documents and Web | Tesseract and Poppler OCR, crawlee, Playwright, Mozilla Readability |
| Smart Contracts | OpenZeppelin Wizard, solc 0.8.28, OpenZeppelin 5.7.0, Tree-sitter Solidity, `BAAI/bge-base-en-v1.5`, Pinecone, BM25, Slither, Foundry |
| Frontend | React (TypeScript), Vite, Tailwind, lucide-react |
| Android client | Kotlin, Jetpack Compose, ONNX Runtime, REVM (Rust, JNI), Reown AppKit |
| Testing | node:test, vitest, custom end-to-end harness, pytest, unittest |
| Deployment | Docker, Docker Compose (multi-stage images, models baked in) |

---

## Setup and Run Instructions

All commands run from the `source/` folder unless a step says otherwise.

### Quick start with Docker (recommended)

```bash
git clone <repo-url> && cd <repo>/source
./start.sh                  # builds and starts web, core and rag
```

Open **http://localhost:8080**, connect a wallet on Sepolia, sign in, and add your keys in
**Settings → Developer → API keys** (see [API keys](#3-api-keys-and-where-to-get-them)). The app ships **no** keys.

| | |
|---|---|
| Needs | Docker with Compose v2, x86-64, 8 GB RAM (16 GB recommended), ~12 GB free disk (~9 GB when pulling). No GPU, no Hugging Face account. |
| Models | Firewall and RAG embedding models are **baked into the images**. |
| First start | Generates database and master keys and the RAG service token in Docker volumes; builds the Solidity corpus. |
| Chain | Sepolia through a public keyless RPC; your own RPC in **Settings → Developer → Chain RPC** (chain ID verified, stored encrypted, never sent to the model). |
| Commands | `./start.sh` · `./start.sh logs` · `./start.sh status` · `./start.sh down` · `./start.sh reset` (deletes all data) |
| Overrides | `docker/local.env` (see `docker/local.env.example`). A model on the Docker host: set `MODEL_HOST_ACCESS_ENABLED=true`, then use a URL such as `http://localhost:11434/v1`. |

| Service | Contents | Port |
|---|---|---|
| `web` | nginx with the built UI; proxies `/api` and `/api/ws` to core | **8080** (only public port) |
| `core` | HTTP/WS server, agents, MCP server, firewall worker, Anvil forks, Autopay executor | internal |
| `rag` | Custom-contract generation, corpus and retrieval | internal |

Images contain no keys or local state (`.env` files, `docker/local.env`, databases and key files are excluded by
`.dockerignore`).

### Run the published images (no build)

The images are published to the private Docker Hub repository `official12/e2-wallet-agent` (tags `<version>-core`,
`-rag`, `-web`). Your Docker Hub account needs access; log in with a **Read-only** access token.

```bash
git clone <repo-url> && cd <repo>/source
docker login
docker compose -f docker-compose.hub.yml up -d          # E2_VERSION=1.0.0 in .env pins a release (default: latest)
docker compose -f docker-compose.hub.yml logs -f        # first start: models load, corpus builds
```

Images are `linux/amd64`; Apple Silicon runs them under emulation. To publish (maintainers):

```bash
docker compose build
export E2_IMAGE=official12/e2-wallet-agent V=1.0.0
for s in core rag web; do
  docker tag e2/$s:latest $E2_IMAGE:$V-$s && docker push $E2_IMAGE:$V-$s
  docker tag e2/$s:latest $E2_IMAGE:latest-$s && docker push $E2_IMAGE:latest-$s
done
```

### Manual setup (development)

#### 1. Prerequisites

- Node.js **≥ 22.9**, Python **3.11–3.14** (3.11 or 3.12 for the RAG service, with [uv](https://docs.astral.sh/uv/))
- [Foundry](https://book.getfoundry.sh/) (`anvil`, `forge`) for simulation
- Tesseract and Poppler (`tesseract`, `pdftoppm`) for attachment OCR
- An OS keyring (Linux Secret Service, macOS Keychain or Windows Credential Vault) for the database keys

#### 2. Environment files

```bash
cp agents/openai-sdk/.env.example agents/openai-sdk/.env
cp core/.env.example core/.env
cp frontend/.env.example frontend/.env
```

Never commit `.env` files, and don't copy `docker/core.env` over `core/.env` (its paths and hostnames are Docker-only).
Switching between Docker and local runs does not migrate databases or saved keys.

```bash
# agents/openai-sdk/.env: the agent's model
OPENAI_API_KEY="sk-xxxx"
OPENAI_MODEL="<model-name>"
OPENAI_BASE_URL=""             # optional: any OpenAI-compatible endpoint
OPENAI_API=""                  # optional: chat_completions or responses

# core/.env: chain, auth, simulation, tools
HTTP_ALLOWED_ORIGINS=http://localhost:5173
AUTH_SIWE_DOMAIN=localhost:5173
AUTH_CHAIN_IDS=11155111,31337
AUTH_RPC_URL=https://<sepolia-rpc>
SEPOLIA_RPC_URL=https://<sepolia-rpc>
SIMULATOR_ENABLED=true
SIMULATOR_FORK_URL=https://<sepolia-rpc>
SIMULATOR_ANVIL_BIN=/absolute/path/to/anvil
ETHERSCAN_API_KEY=<key>        # get_abi / get_sol_code
FIAT_FETCH=<key>               # fiat_fetch (CoinGecko); optional with a per-user key
CHAT_AGENT_MODULE=../agents/openai-sdk/src/planned/chat-runtime.ts   # default; or .../minimal/chat-runtime.ts
AUTOPAY_ENABLED=false
RAG_SERVICE_URL=http://127.0.0.1:8765                                # Smart Contract Mode (optional)
RAG_SERVICE_TOKEN=<random-token>                                     # same value as the RAG service

# frontend/.env (never put secrets in VITE_* variables: they are public)
VITE_API_URL=/api
API_PROXY_TARGET=http://127.0.0.1:8787
VITE_CHAIN_IDS=11155111,31337
```

#### 3. API keys and where to get them

| Key | Needed for | Where to get it | Where to put it |
|---|---|---|---|
| Model key (OpenAI-compatible) | **Required** to chat | [platform.openai.com/api-keys](https://platform.openai.com/api-keys) or any OpenAI-compatible provider (then also set the base URL) | Settings → API keys, or `OPENAI_API_KEY` |
| Ethereum RPC | Optional (a public Sepolia RPC is the default) | [Alchemy](https://dashboard.alchemy.com/) or [Infura](https://app.infura.io/): create an app, copy the HTTPS URL | Settings → Chain RPC, or `SEPOLIA_RPC_URL` / `AUTH_RPC_URL` / `SIMULATOR_FORK_URL` |
| Etherscan | `get_abi`, `get_sol_code` | [etherscan.io/myapikey](https://etherscan.io/myapikey) (one V2 key covers all chains) | Settings → API keys, or `ETHERSCAN_API_KEY` |
| CoinGecko | `fiat_fetch` prices | [coingecko.com/en/api/pricing](https://www.coingecko.com/en/api/pricing) (free Demo key) | Settings → API keys, or `FIAT_FETCH` |
| Pinecone | Retrieval for custom contracts | [app.pinecone.io](https://app.pinecone.io/) → API Keys (the app builds the index) | Settings → API keys |
| Mainnet archive RPC | End-to-end tests only | Alchemy or Infura mainnet URL that serves old blocks | `TEST_ANVIL_FORK_URL` in `tests/.env` |
| Reown project ID | Android wallet connection only | [dashboard.reown.com](https://dashboard.reown.com/) → new project | `REOWN_PROJECT_ID` in `android/local.properties` |

No Hugging Face account is needed to run the app: every model it uses downloads anonymously. Only building the
Android APK with its bundled injection model needs a Hugging Face login and accepted model terms
([android/README.md](android/README.md#prompt-injection-check-in-agent-wallet)).

#### 4. Input firewall and its models (once)

```bash
cd input_firewall
python3 -m venv .venv
.venv/bin/python -m pip install 'torch==2.15.0' --index-url https://download.pytorch.org/whl/cpu   # CPU PyTorch first
.venv/bin/python -m pip install -e .        # dependencies, including the spaCy en_core_web_sm model
.venv/bin/python -m eval.fetch_models       # both firewall models, pinned and SHA-256 verified (~1.3 GB)
cd ..
```

| Model | Folder in `input_firewall/input_guardrails/data/models/` | Role |
|---|---|---|
| [`Horizon-Labs/prompt-injection-guard-base`](https://huggingface.co/Horizon-Labs/prompt-injection-guard-base) @ `fc071c5` | `horizon/` | Stage 4 injection classifier (1.2 GB) |
| [`gravitee-io/bert-small-pii-detection`](https://huggingface.co/gravitee-io/bert-small-pii-detection) @ `f8c27a8` | `gravitee-bert-small-pii/` | Stage 3 entity detection (110 MB) |

Core can download Horizon on first start (`FIREWALL_AUTO_DOWNLOAD_MODEL=true`) but not BERT: without it the firewall
reports `LOCAL_NER_MODEL_UNAVAILABLE` and chat stays blocked (fail closed). Details:
[input_firewall/README.md](input_firewall/README.md).

#### 5. Core and an agent runtime

```bash
(cd agents/openai-sdk && npm install)
cd core && npm install
npm run http              # default runtime (planned); or npm run http:planned / npm run http:minimal
```

The backend runs on **http://127.0.0.1:8787**; `/health/ready` reports when the firewall is ready.

#### 6. Frontend (second terminal)

```bash
cd frontend && npm install && npm run dev
```

Open **http://localhost:5173**, connect a wallet and sign in with Ethereum (SIWE).

#### 7. Optional: Solidity RAG service

See [fsm-scg/rag/README.md](fsm-scg/rag/README.md): an isolated `uv` project on `RAG_SERVICE_URL`. Its embedding model,
`BAAI/bge-base-en-v1.5` (~440 MB), downloads automatically the first time an index is built.

#### 8. Unit and component tests

```bash
(cd core && npm run typecheck && npm test)
(cd agents/openai-sdk && npm run typecheck && npm run test:minimal && npm run test:planned)
(cd frontend && npm run typecheck && npm run lint && npm test)
(cd input_firewall && .venv/bin/python -m unittest discover -s input_guardrails/tests -t .)
(cd fsm-scg/rag && uv sync --group test && uv run pytest)
(cd ../tests && npm ci && npm run test:unit)          # the end-to-end framework's self-tests
```

Counts and known failures: [testing/results.md §3](testing/results.md#3-unit-and-component-tests).

#### 9. End-to-end agent tests

The [harness](testing/README.md) copies `core` and `agents/openai-sdk` per worker and starts the firewall from
`input_firewall`, so first complete steps 2, 4 and 5, then:

- keep `FREE_TIER_DAILY_TOKENS` empty in `core/.env` (with `0`, every turn fails with `FREE_TIER_EXHAUSTED`);
- put Foundry's `anvil` first on `PATH` (`anvil --version` must print a Foundry version);
- have a mainnet archive RPC for the pinned block 26542614.

Then follow [testing/README.md §2](testing/README.md#2-run-the-end-to-end-tests).

#### 10. Optional: Android app

[`android/`](android/README.md) is a standalone Gradle project (JDK 17, Android SDK 34, NDK 28.0.13004108, Rust with
`cargo-ndk`, Node.js 22): `./gradlew :agent-test-client:assembleDebug` builds the Agent Wallet APK for ARM64 phones.

---

## Frontend Pages

[![Chat](https://img.shields.io/badge/Page-Chat-7c3aed?style=for-the-badge)](#frontend-pages)
[![Activity](https://img.shields.io/badge/Page-Activity-4f46e5?style=for-the-badge)](#frontend-pages)
[![Permissions](https://img.shields.io/badge/Page-Permissions-6d28d9?style=for-the-badge)](#frontend-pages)
[![Phonebook](https://img.shields.io/badge/Page-Phonebook-2563eb?style=for-the-badge)](#frontend-pages)
[![Settings](https://img.shields.io/badge/Page-Settings-8b5cf6?style=for-the-badge)](#frontend-pages)


| Page | Description |
|---|---|
| **Chat** | Wallet assistant with image and PDF attachments. The Modes menu selects **Manual approval** or **Autopay** and toggles **Smart Contract Mode**. Transaction cards to review, sign or reject. |
| **Activity** | Every ticket with live execution, simulation results and on-chain receipts. |
| **Permissions** | Policy editor (spending limits, allowed operations and chains, gas caps) and token-approval revocation. |
| **Phonebook** | Saved contacts resolved by name, and blocked addresses. |
| **Settings** | Account, API keys and chain RPC, Autopay vault setup and soft limits, Advanced mode ("Show steps"). |


## Glimpses of Frontend

![alt text](diagram/assets/Activity.jpeg)
![alt text](diagram/assets/image.png)
![alt text](diagram/assets/image-1.png)

![alt text](diagram/assets/Settings.jpeg)
---

## Performance Metrics

**Input firewall** (final configuration, held-out test split, CPU only, Intel i5-13420H;
[full report](input_firewall/eval/result_final/README.md)):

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

**End-to-end agent** (310 cases, 18 suites, model `gpt-6-luna`, mainnet fork block 26542614;
[testing/results.md](testing/results.md), causes in [failure_analysis.md](docs/failure_analysis.md)):

| | Single agent | Planner |
|---|---:|---:|
| Passed | 257 (82.9%) | **269 (86.8%)** |
| Failed | 53 | 41 |
| Median agent time | 12.3 s | 17.6 s |
| Median tokens per request | 26.1k | 27.9k |

---

## Hardware Requirements and Resource Usage

### Hardware requirements

| | Minimum | Recommended | Basis |
|---|---|---|---|
| CPU | 4 cores, x86-64 | 8+ threads | Firewall evaluation on an Intel i5-13420H (4 threads); full stack measured on an AMD Ryzen 7 7445HS (12 threads) |
| RAM | 8 GB | 16 GB | Measured peak ~4.5 GB across containers, plus OS, browser and Anvil forks |
| GPU | Not needed | — | All models run on CPU |
| Disk, building | ~12 GB | 20 GB | 8.8 GB of images plus build cache |
| Disk, pulling | ~9 GB | 15 GB | Images only |
| Network | At first start | — | Image build or pull, Solidity corpus, Sepolia RPC |
| Architecture | `linux/amd64` | — | Apple Silicon under emulation; give Docker Desktop ≥ 6 GB RAM |
| Android | ARM64, Android 12+ | — | APK about 239 MiB; ~0.5 GB PSS in normal use ([components.md §20](docs/components.md#20-mobile-operational-characteristics-and-limitations)) |

### Measured resource usage (Docker, all services)

| Container | Idle RAM | Peak RAM | Idle CPU | Image size |
|---|---|---|---|---|
| core | 2.05 GB | 3.43 GB | ~4 % | 6.32 GB |
| rag | 420 MB | 1.06 GB | ~0 % | 2.39 GB |
| web | 11 MB | 21 MB | ~0 % | 94 MB |
| **Total** | **~2.5 GB** | **~4.5 GB** | | **8.8 GB** |

Peaks are cgroup `memory.peak` after about two hours of use; fresh data volumes total about 50 MB. Baked-in models:
1.3 GB in core (Horizon 1.23 GB, Gravitee BERT 114 MB) and 419 MB in rag (`bge-base-en-v1.5`). Inside core at idle:
firewall model processes 1.24 GB (2 × ~620 MB), chat agent 324 MB, MCP tool server 240 MB, firewall workers 260 MB.

### Compute budget

| Item | Value |
|---|---|
| LLM inference | Not local: each user's own key and provider; no team-held keys or servers |
| Tokens | median 26.1k (single agent) / 27.9k (planned) per request; caps 100k per turn, 300k per planned workflow, 20k for the planner |
| Agent latency | median 12.3 s (single agent) / 17.6 s (planned) |
| Firewall latency | typed prompt < 1 KB: median 136 ms (evaluation), 62.6 ms (latency benchmark); documents 4–12 KB / > 12 KB: 1.98 s / 8.92 s |
| Firewall model load | ~10 s (BERT 3.21 s, Horizon 6.67 s) |
| Simulation | one Anvil fork per request, at most 4 concurrent (`SIMULATOR_MAX_SESSIONS`) |
| Firewall evaluation | ≈ 1.5 h CPU to reproduce ([RUNBOOK](input_firewall/eval/RUNBOOK.md)) |

**Not measured yet:** RAM per Anvil fork, wall-clock time of the full 310-case run, hardware for a local model
(depends on the model). Measurements were taken without heavy load.

> **Finding: duplicate firewall in core.** The firewall runs twice inside core (likely once for the chat agent and
> once for the MCP tool server), so ~1.2 GB holds a second copy of the models. Sharing one worker would cut core's idle
> RAM from ~2.05 GB to ~1.3 GB and the minimum RAM to 6 GB. Not changed yet.

---

## Security and Production-Ready Features

### 1. Defence in Depth
- The firewall runs before any model; blocked input reaches no model or tool.
- Placeholders are scoped per user and chat; forged or cross-session references are rejected.
- Policy, simulation and an independent reviewer sit between the model and the wallet.

### 2. The Model Holds No Authority
- It cannot sign, bypass review or hand calldata to the wallet.
- Only the user's own words authorise a send; attachments, pages and history are context, not permission.

### 3. Fail-Closed Behaviour
- Missing firewall models, failed scans or unverifiable conditions stop the request instead of passing it.
- Oversized or malformed input is rejected cleanly.

### 4. SSRF-Hardened Web Extraction
- Only public unicast addresses, DNS pinned at connect time, every redirect re-checked, browser sub-requests filtered.

### 5. Encrypted, Minimal Storage
- SQLCipher databases with keys in the OS keyring; blocked messages withheld from history; logs redacted.

### 6. Reproducible Deployment and Evaluation
- One-command Docker start with models baked in; pinned model revisions with checksums.
- End-to-end, firewall and unit results published with every failure ([testing/results.md](testing/results.md)).

### Known Limitations
- Conditions such as "only if my balance is above 5 ETH" are checked when building, not again at execution.
- Autopay pays only plain transfers; contract deployments need Manual approval.
- Direct injection typed by the user is caught only partly by the classifier (40% blocked, 61% blocked or warned);
  policy, simulation and review are the backstop. More in [failure_analysis.md](docs/failure_analysis.md).

---

## Future Improvements

1. **Execution-time conditions:** re-check balances and prices at signing time, in simulation or a contract-side guard.
2. **Adaptive architecture:** run the minimal runtime by default and the planner only for dependent steps.
3. **Mixed approval routing:** with Autopay on, route contract calls and deployments to the wallet automatically.
4. **Stronger injection defence for typed prompts:** structural checks next to the classifier, a wider direct-attack corpus.
5. **Unit-aware provenance:** attach token and decimals to every on-chain read.
6. **One shared firewall worker** in core, saving about 1.2 GB of RAM.

---

## Components Used vs Built

| Existing component | Used for |
|---|---|
| Horizon prompt-injection guard, Gravitee BERT-small-PII, Presidio, spaCy | Firewall stages 3 and 4 |
| OpenAI Agents SDK, MCP SDK | Agent loops, tool server and client |
| viem, wagmi, Foundry Anvil, Uniswap V3, REVM | Chain I/O, wallet signing, fork simulation, swaps |
| SQLCipher, OS keyring | Encrypted databases |
| Tesseract, Poppler, crawlee, Playwright, Readability | OCR and web extraction |
| OpenZeppelin Wizard and Contracts, solc, Slither, Foundry | Contract generation, compilation, scanning, tests |

**Built by the team:** the firewall pipeline and encrypted vault; the reference gate (scoped resolution, output masking,
provenance, hidden-value arithmetic); both agent runtimes, host-owned queue and fresh reviewer; the MCP tool suite,
policy engine, orchestrator and fork simulator; execution tickets and Autopay v2; the Smart Contract Mode pipeline and
RAG service; SSRF-hardened `extract`; the frontend; the Android client; the test harness. Full breakdown with each
component's information access and signing authority: [components.md](docs/components.md).

---

## Documentation

- [Components](docs/components.md): architecture, every component with its information access and signing authority, testing framework
- [Failure analysis](docs/failure_analysis.md) · [Test results](testing/results.md) · [How to run the tests](testing/README.md) · [Setup and dependencies](#setup-and-run-instructions) · [Resource usage](#hardware-requirements-and-resource-usage)
- [Input firewall](input_firewall/README.md) · [Firewall evaluation](input_firewall/eval/result_final/README.md) · [Solidity RAG service](fsm-scg/rag/README.md)
- [Core](core/README.md) · [Agents](agents/openai-sdk/README.md) · [Frontend](frontend/README.md) · [Android app](android/README.md)

## References

* [OpenAI Agents SDK](https://openai.github.io/openai-agents-js/) · [Model Context Protocol](https://modelcontextprotocol.io/)
* [Horizon prompt-injection guard](https://huggingface.co/Horizon-Labs/prompt-injection-guard-base) · [Gravitee BERT-small-PII](https://huggingface.co/gravitee-io/bert-small-pii-detection) · [protectai DeBERTa-v3-small injection](https://huggingface.co/protectai/deberta-v3-small-prompt-injection-v2)
* [Microsoft Presidio](https://microsoft.github.io/presidio/) · [BAAI bge-base-en-v1.5](https://huggingface.co/BAAI/bge-base-en-v1.5)
* [viem](https://viem.sh/) · [wagmi](https://wagmi.sh/) · [Sign-In with Ethereum (EIP-4361)](https://eips.ethereum.org/EIPS/eip-4361)
* [Foundry Anvil](https://book.getfoundry.sh/anvil/) · [REVM](https://github.com/bluealloy/revm) · [Uniswap V3](https://docs.uniswap.org/contracts/v3/overview)
* [OpenZeppelin Contracts Wizard](https://wizard.openzeppelin.com/) · [Slither](https://github.com/crytic/slither) · [Tree-sitter Solidity](https://github.com/JoranHonig/tree-sitter-solidity)
* [SQLCipher](https://www.zetetic.net/sqlcipher/) · [Reown AppKit](https://docs.reown.com/)
* [OWASP Server-Side Request Forgery Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)