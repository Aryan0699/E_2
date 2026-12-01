# Technical Specification & System Architecture Document
**Target system:** Ethereum AI wallet agent (React/wagmi client, TypeScript core host, Python input firewall, selectable OpenAI-Agents-SDK runtimes, MCP tool server, Anvil fork simulation, browser-wallet and Autopay execution)
**Branch described:** `single_agent_and_planner_agent` (December 2026). Paths are relative to the repository root and were checked against the tree.

---

## 1. Executive summary and architecture overview

The system is a local-first access layer between an existing open-source/third-party language model and an Ethereum wallet. The user states an intent in natural language. Before any model sees it, an **input firewall** blocks secrets, replaces addresses/contacts/amounts/dates with vaulted placeholders and scores prompt injection. A **runtime** (one of two, chosen at start-up) lets a model call MCP tools to resolve references, read the chain, convert exact amounts, and queue unsigned transactions in a **host-owned queue**. The host simulates the queue on private Anvil forks under deterministic **policy**, stores the result, and a fresh **reviewer** model checks that the construction matches the request. Approved sends are **published as an execution ticket from the stored simulation** (no second simulation). The user's browser wallet signs each transaction (or an explicitly opted-in **Autopay** wallet sends within a budget); core verifies receipts on chain. The model never signs, never holds keys and never chooses the user identity.

```mermaid
flowchart TD
    subgraph Browser["1. Browser (frontend/)"]
        UI["React + Vite + wagmi UI\nchat, activity, permissions, phonebook, ticket review"]
        Wallet["Wallet extension (injected EIP-1193)\nuser signatures: SIWE, transactions"]
    end

    subgraph Core["2. Core host process (core/, Node >= 22.9)"]
        HTTP["HTTP + WebSocket server\nsrc/http/server.ts, app.ts, ws/"]
        Auth["Auth: account + SIWE sessions\nsrc/auth.ts"]
        ChatSvc["Chat service, run limits, reference gate\nsrc/chat/"]
        Orch["Deterministic orchestrator\nsrc/orchestrator/"]
        Policy["Policy engine\nsrc/policy/"]
        Sim["Simulator service + fork pool\nsrc/simulator/"]
        Tx["Intent review records, reviewed publication\nsrc/transactions/"]
        Exec["Execution service, claims, receipt verification\nsrc/execution/"]
        Auto["Autopay: keystore, arming, executor\nsrc/autopay/"]
        Store[("Encrypted app DB (SQLCipher)\nvault DB (SQLCipher)\nsrc/db, src/repositories, src/connectors/sqlcipher")]
        FWSup["Firewall supervisor\nsrc/firewall/"]
        Docs["Attachment extraction (OCR)\nsrc/chat/document-extraction.ts"]
    end

    subgraph Runtime["3. Selectable agent runtime (in-process in core, agents/openai-sdk/src/)"]
        Shared["shared/chat-runtime.ts\nconfig, model provider, DB adapter, MCP connection"]
        Min["minimal/ : builder + reviewer"]
        Plan["planned/ : tool-free planner + code coordinator + same builder + reviewer"]
        Queue["Host-owned build queue (minimal/tools.ts)"]
        Rev["Fresh intent reviewer (minimal/reviewer.ts)"]
    end

    subgraph PyFW["4. Python input firewall process (input_firewall/)"]
        Stages["Stage 1 canonicalize, 2 secrets (BLOCK),\n3 entities (Presidio/spaCy), 4 injection (Llama Prompt Guard 2)"]
    end

    subgraph MCP["5. MCP tool server child process (core/src/mcp/server.ts, stdio)"]
        Tools["registry.ts: resolve, to_base_units, swap_tokens, build_txn,\nbuild_smart_txn, read_chain, get_abi, get_sol_code, fiat_fetch,\nlookup_token, reference_calculator, extract, propose/simulate/\nsimulation_result/execution_status/execution_transactions"]
        HostRT["host_runtime.ts: per-call trusted identity,\nlazy Anvil forks, own firewall for extract"]
    end

    subgraph Forks["6. Anvil forks (Foundry, local ports)"]
        Anvil["one fork session per simulation,\nbounded by SIMULATOR_MAX_SESSIONS"]
    end

    subgraph External["7. External services"]
        Model["Model provider API (OpenAI-compatible)"]
        RPC["EVM RPC nodes"]
        Scan["Etherscan / fiat price APIs / crawled web pages"]
    end

    UI <-->|"REST + WebSocket /ws (Bearer / first auth message)"| HTTP
    UI <-->|"EIP-1193 requests"| Wallet
    HTTP --> Auth
    HTTP --> ChatSvc
    HTTP --> Exec
    HTTP --> Auto
    ChatSvc --> FWSup
    ChatSvc --> Docs
    FWSup <-->|"stdio NDJSON RPC (vault.resolve)"| Stages
    FWSup <--> Store
    ChatSvc -->|"CHAT_AGENT_MODULE selects one"| Shared
    Shared --> Min
    Shared --> Plan
    Plan -->|"active subtask + prior outcomes"| Min
    Min --> Queue
    Queue -->|"simulate_transaction({})"| Orch
    Orch --> Policy
    Orch --> Sim
    Sim <-->|"HTTP JSON-RPC"| Anvil
    Anvil -.->|"fork state"| RPC
    Orch --> Tx
    Tx --> Store
    Tx --> Rev
    Rev -->|"approve send: publish stored simulation"| Exec
    Exec -->|"ticket + WS ticket.update"| UI
    Exec --> Auto
    Exec -->|"receipts"| RPC
    Shared <-->|"stdio MCP (JSON-RPC)"| Tools
    Tools --> HostRT
    HostRT --> Orch
    Tools <-->|"HTTPS / JSON-RPC"| RPC
    Tools <-->|"HTTPS"| Scan
    Min <-->|"HTTPS"| Model
    Plan <-->|"HTTPS"| Model
```

**Two runtimes, one host.** `npm run http:minimal` or `npm run http:planned` (core) set `CHAT_AGENT_MODULE` and import `src/http/server.ts` (`core/scripts/start-minimal-chat.ts`, `start-planned-chat.ts`); `npm run http` uses the env value, whose code default is `../agents/openai-sdk/src/minimal/chat-runtime.ts` (`core/src/config/env.ts:133`). The core server dynamically imports the module's `createChatAgentRuntime`. Both entry points call the same `shared/chat-runtime.ts` with a `RuntimeDefinition`; there is no central architecture flag. The minimal runtime handles the whole request in one builder invocation. The planned runtime adds a tool-free planner and a code coordinator that dispatches subtasks sequentially to the same builder and waits for each ticket to settle before the next logical stage.

---

## 2. Communication boundaries

| Boundary / link | Protocol and format | Transport | Notes |
|---|---|---|---|
| Browser to core | REST JSON (`Authorization: Bearer`), WebSocket `/ws` with `{id,type,payload}` envelopes; token sent in the first `auth` message, never the URL | HTTP(S) / WS(S); dev proxy `/api` | Chat, workflow and trace subscriptions, ticket updates and submitted-step verification share one socket (`docs/spec/frontend.md`) |
| Browser to wallet | EIP-1193 via wagmi `injected()` | Extension messaging | SIWE and every transaction are signed here; core never receives the user's key |
| Browser to RPC | JSON-RPC (balance, gas, nonce preflight) | HTTPS to `VITE_RPC_URL_<id>` | Public config; separate from core's RPCs |
| Core to Python firewall | Bidirectional NDJSON RPC | child-process **stdio** | Python never opens a database; vault writes go through `vault.resolve` handled in `src/firewall/vaultBridge.ts` |
| Core to agent runtime | Typed `ChatAgentRuntime` / `ChatHost` interface | **in-process** dynamic import | Identity, wallet, chain, execution mode and reference gate are supplied by core, not by the model (`src/chat/agent-runtime.ts`) |
| Agent runtime to MCP server | Model Context Protocol JSON-RPC 2.0 | child-process **stdio** (`node --import tsx src/mcp/server.ts`) | Static tool allowlist `MCP_ALLOWED_TOOLS`; per-call host identity in MCP `_meta`; child receives only keyring/session-bus env plus explicit `MCP_*` |
| MCP server to orchestrator/simulator/execution | In-process calls (`host_runtime.ts`) | same process as the MCP child | Own DB connection, lazy Anvil forks, own firewall instance for the `extract` tool |
| Simulator to Anvil | JSON-RPC 2.0 | HTTP on `127.0.0.1:<free port>` | `anvil --fork-url ...` per session; bounded by `SIMULATOR_MAX_SESSIONS` |
| Runtime to model provider | HTTPS (OpenAI Responses or chat-completions via `OPENAI_BASE_URL`) | internet or local gateway | Sanitized prompt only; `OPENAI_API_KEY` stays in the host process, never forwarded to MCP |
| MCP tools to chain / explorers / web | JSON-RPC, REST, crawled HTML | HTTPS | viem, Etherscan, fiat sources, crawlee/Playwright for `extract` |
| Core to RPC (verification, auth) | JSON-RPC | HTTPS | ERC-1271/SIWE verification via `AUTH_RPC_URL`; receipt checks in `src/execution/viem-verifier.ts` |
| Core to OCR tools | argv, no shell | child processes `tesseract`, `pdftoppm` | `src/chat/document-extraction.ts` (lines 98, 203) |
| Core to disk | SQLCipher | file | App DB `core/data/app.db`, vault DB `core/data/firewall_vault.db`; keys from OS keyring (`@napi-rs/keyring`) |

---

## 3. Module breakdown

### 3.1 `frontend/` (React, Vite, wagmi, viem)
Pages: Chat, Activity, Permissions, Phonebook, plus the `?ticket=<id>` review screen. Key code: `src/features/chat` (live backend, workflow subscriptions, attachments, seed review, trace), `src/features/execution` (shared controller, wallet runner, previews, approvals), `src/features/realtime/socket.ts` (single reconnecting WebSocket), `src/features/autopay`, `src/features/auth`. Full detail, browser storage and known issues: [docs/spec/frontend.md](docs/spec/frontend.md).

### 3.2 `core/src/http` (API host)
`server.ts` composes everything, requires `HTTP_ALLOWED_ORIGINS`, `AUTH_SIWE_DOMAIN`, `AUTH_CHAIN_IDS`, `AUTH_RPC_URL`; `app.ts` mounts routes (`routes/auth, policy, phonebook, autopay, upload, simulation, transaction_history, transaction_visualization, delete_chat_history, cancel_prompt, health`), execution routes via `src/execution/http/execution-http.ts`; `ws/ws-server.ts`, `ws/dispatcher.ts`, `ws/handlers/{chat,ticket,stats}.handlers.ts` implement the WebSocket protocol; `middleware/` has authentication, validation and the policy-unlock guard.

### 3.3 `core/src/auth.ts`, `core/src/users`
Account signup/login (password hash, lockout), SIWE nonce/verify with an allowed domain and chain list, session tokens (default TTL 12 h, max 7 days), wallet-to-account linking. Persistence in `src/users/database.ts` (`DbUserStore`, `DbSessionStore`).

### 3.4 `core/src/chat`
`chat.service.ts` runs the firewall-first turn pipeline with per-user run and pending-firewall limits; `chat-sessions.ts` owns chat rows and run recovery; `reference-gate.ts` resolves scoped placeholders on tool input and masks known values on tool output; `rehydrate.ts` gives real values back to the authenticated owner; `document-extraction.ts` extracts PDF/image attachments (Poppler `pdftoppm`, Tesseract) and treats the output as external content; `chat-trace.ts` backs the advanced trace stream; `agent-runtime.ts` is the contract the runtimes implement.

### 3.5 `core/src/firewall` and `input_firewall/input_guardrails`
TypeScript supervisor (`pythonWorker.ts`, `firewall.service.ts`, `vaultBridge.ts`, `ndjson.ts`, `protocol.ts`, `modelProvisioner.ts`) spawns `python -m input_guardrails.worker`. Python pipeline (`core/pipeline.py`, `stages/stage1_canonicalization.py`, `stage2_secret_detection.py`, `stage3_entity_replacement.py`, `stage4_injection_detection.py`; adapters `entity_detector/presidio_detector.py`, `injection_classifier/prompt_guard_classifier.py`, `storage/ipc_vault.py`): canonicalize, block secrets and seed phrases, prepare entities, classify injection, then commit placeholders to the vault via IPC. Details: [docs/spec/firewall.md](docs/spec/firewall.md).

### 3.6 `agents/openai-sdk/src` (runtimes)
- `shared/chat-runtime.ts`: configuration (`config.ts`), model provider (`adapters/model-provider.ts`), core DB adapter (`adapters/core-db-store.ts`), MCP connection (`adapters/stdio-tool-provider.ts`, `resolving-mcp-server.ts`), reviewed wallet builder setup.
- `minimal/`: `runtime.ts`, `chat-runtime.ts`, `agent.ts` (builder loop), `prompt.ts`, `tools.ts` (host-owned queue and tool adapter), `reviewer.ts` (fresh reviewer with a `ReviewSchema` verdict).
- `planned/`: `planner.ts` (tool-free planner, `PLANNER_MAX_STEPS`), `runtime.ts` (coordinator), `store.ts` (persistent workflow state), `chat-runtime.ts`.
- `ports/` (state store, tool provider), `adapters/` (in-memory, local SQLite and core-DB stores), `flow-log.ts`.
Other agent directories (`agents/langgraph`, `agents/conformance`, `agents/planner_executor`) are placeholders or documentation only. See [docs/spec/agents.md](docs/spec/agents.md).

### 3.7 `core/src/mcp` and `core/src/mcp/mcp_tools`
`server.ts` registers every entry of `registry.ts` on an `McpServer` (stdio). `host_runtime.ts` supplies the trusted caller (from MCP `_meta`, else `MCP_HOST_*` for the CLI, else fails closed) and lazily builds simulator, orchestrator, execution service and an `extract` firewall. Tool files live under `mcp_tools/` (for example `swap_tokens.ts`, `to_base_units.ts`, `resolve.ts`, `build_txn.ts`, `build_smart_txn.ts`, `read_chain.ts` + `read_chain_tool/`, `extract.ts` + `extract/`, `simulate_transaction.ts`, `propose_transaction.ts`, `execution_status.ts`). Tools never sign or broadcast. See [docs/spec/mcp.md](docs/spec/mcp.md) and [docs/spec/tools.md](docs/spec/tools.md).

### 3.8 `core/src/orchestrator`, `core/src/policy`
`orchestrator.ts` runs pre-policy, fork simulation and post-policy for an intent and records the run (`orchestrator.result.ts`, `orchestrator.trace.ts`, `simulation-summary.ts`, `simulation-digest.ts`); `adapters/policy-engine.adapter.ts` connects the policy engine. `policy/` has `pre-policy.ts`, `post-policy.ts`, `batch-limits.ts` (the fixed ten-transaction cap was removed), `policy_validator.ts`, `config-loader.ts`, `tagged-call.ts`. User policies and across-wallet limits are stored in the app DB (`repositories/user-policy.repository.ts`, `across-wallet-policy.repository.ts`, `policy-usage.repository.ts`). See [docs/spec/orchestrator.md](docs/spec/orchestrator.md), [docs/spec/policy.md](docs/spec/policy.md).

### 3.9 `core/src/simulator`
`simulator.service.ts`, `chain-fork.ts` (Anvil process, free-port allocation, RPC client), `session-pool.ts` (bounded fork sessions), `state-cache.ts`, `request-adapter.ts`, `report-adapter.ts`, and `eoa/` (EOA session, simulator, executor, failure reasons). See [docs/spec/simulator.md](docs/spec/simulator.md).

### 3.10 `core/src/transactions`
`intent-review.ts` (review snapshots, queued items, reference origins, attempts), `reviewed-execution.ts` (`createReviewedExecution`: publication of an approved stored simulation, prepare-only previews), `workflow-limits.ts` (parent workflow limits). See the reviewer spec listed in the index.

### 3.11 `core/src/execution`
`execution.service.ts` (ticket state machine, claims, wallet authorization, hash reports, recovery), `execution.runtime.ts`, `viem-verifier.ts` (receipt verification: a mined transaction must match the ticket step), `step-watcher.ts`, `execution-events.ts`, `token-spending.ts`, `record-prepared-run.ts`, `http/execution-http.ts` (`/execution/tickets/*`). See [docs/spec/execution.md](docs/spec/execution.md).

### 3.12 `core/src/autopay`
Per-request opt-in server-side wallet: `autopay.keystore.ts` and `autopay.crypto.ts` (key hierarchy, encrypted wallet), `autopay.arming.ts` (passphrase-armed sessions with budget, per-transaction cap and expiry), `autopay.executor.ts` (sends checked tickets), `autopay.reference-gate.ts`, `autopay.report.ts`, `autopay.service.ts`, `autopay.repository.ts`. Enabled only when `AUTOPAY_ENABLED` is true. See [docs/spec/autopay.md](docs/spec/autopay.md).

### 3.13 `core/src/db`, `core/src/repositories`, `core/src/connectors/sqlcipher`, `core/src/phonebook`
SQLCipher connector (only place a database connection is opened), numbered migrations (`db/migrations`), repositories (vault under `repositories/vault`, chat history, execution tickets, orchestrator runs, transaction history/visualization/spending, reference origins, tool aborts), phonebook storage (`phonebook/database.ts`: contacts and blocked addresses). Keys come from the OS keyring. See [docs/spec/data-layer.md](docs/spec/data-layer.md).

### 3.14 Shared config and contracts
`core/src/config/env.ts` is the only reader of `process.env` for core (zod-validated); `agents/openai-sdk/src/config.ts` for runtime settings. `contracts/*.schema.json` (execution intent, transaction request, simulation report, policy decision, firewall protocol) are the cross-boundary JSON schemas. `core/src/math/exact-arithmetic.ts` supports exact decimal/base-unit conversion (see [docs/exact-amount-conversion.md](docs/exact-amount-conversion.md)).

---

## 4. End-to-end request lifecycle

```mermaid
sequenceDiagram
    autonumber
    actor User
    participant FE as Frontend
    participant Core as Core HTTP/WS + ChatService
    participant FW as Python firewall
    participant RT as Runtime (minimal or planned)
    participant MCP as MCP server (stdio)
    participant Orch as Orchestrator + Policy + Simulator
    participant Rev as Fresh reviewer
    participant Exec as Execution service
    participant W as Wallet extension / Autopay
    participant Chain as EVM

    User->>FE: prompt (+ attachments, Autopay opt-in)
    FE->>Core: WS chat.send (session token already verified)
    Core->>Core: ownership checks, run limits, attachment OCR (external content)
    Core->>FW: NDJSON process(prompt)
    FW-->>Core: ALLOW / SUSPICIOUS / BLOCK + sanitized prompt, vaulted placeholders
    Core->>RT: sanitized prompt + ChatHost (identity, wallet, chain, mode)
    opt planned runtime
        RT->>RT: tool-free planner then code coordinator, one subtask at a time
    end
    RT->>MCP: tools (resolve, to_base_units, read_chain, build_txn, swap_tokens ...)
    MCP-->>RT: masked results; builders append to the host-owned queue
    RT->>Orch: simulate_transaction({}) (host supplies steps, account, chain)
    Orch->>Orch: pre-policy, Anvil fork simulation, post-policy, persist simulation + attempt
    Orch-->>Rev: packet: request, origins, items, outcomes
    Rev-->>RT: approve | rebuild_required | cannot_proceed
    alt approved send
        RT->>Exec: publish ticket from the stored simulation (no re-simulation)
        Exec-->>FE: ticket.update / chat.status ticket_ready
        FE->>W: eth_sendTransaction per step (or Autopay executor in core)
        W-->>Exec: tx hash reported; claims make resend impossible
        Exec->>Chain: receipt verification against the ticket step
        Exec-->>FE: confirmed / failed
        Exec-->>RT: settlement (planned runtime continues to next stage)
    else approved dry run
        Rev-->>FE: prepare-only reviewed preview (no ticket, no signing)
    end
```

Key properties: simulation happens once per attempt; the model receives queue receipts instead of unsigned transaction JSON; a rejected transaction in a multi-transaction ticket does not stop independent steps; dependent steps (approvals, swaps) wait for confirmed parents.

---

## 5. Trust boundaries: what is enforced outside the model

| Control | Where enforced | What the model can and cannot do |
|---|---|---|
| Authentication and ownership | `src/auth.ts`, `src/http/ws/dispatcher.ts`, chat/ticket ownership checks | Model never sees tokens; user, wallet and chain come from the verified session (`ChatHost`) |
| Secrets and seed phrases | Firewall stage 2 (BLOCK), seed-review confirmation (`chat.seed_review`) | Blocked before any model call |
| Entity privacy | Firewall stage 3 + vault; reference gate masks tool output | Model works with placeholders and `<ConnectedWallet>` |
| Prompt injection | Firewall stage 4 (classifier); attachments and web extracts treated as untrusted evidence | Classifier is probabilistic; downstream controls do not depend on it |
| Tool surface | `MCP_ALLOWED_TOOLS` static filter; tools never sign or broadcast | Model cannot reach signing or ticket approval |
| Caller identity inside tools | MCP `_meta` set by the host; fail closed without it | Model cannot pass a different user/wallet/chain |
| Transaction construction | Host-owned queue; deterministic builders (`to_base_units`, `swap_tokens`, `build_*`) | Model cannot inject raw calldata into the simulator |
| Policy limits | `src/policy` pre/post checks, across-wallet usage, phonebook/blocked list | Deterministic; model output cannot override |
| Simulation | Private Anvil forks, post-policy on the report | Required before any ticket |
| Execution authorization | User wallet signature; ticket claims, wallet authorization, one hash per attempt, receipt verification (`viem-verifier.ts`) | Model cannot sign; mismatched transactions are rejected |
| Autopay | Per-request opt-in, passphrase-armed session id, budget/per-tx/expiry limits enforced in core | Session id travels in the WS payload, not the prompt |
| Resource limits | `CHAT_MAX_*`, run timeout, firewall timeouts, simulator session cap | Model cannot raise them |

Not enforced outside the model (be explicit): the **planner's** semantic fidelity (code validates ids/dependency order and step count only); the **reviewer** is itself an LLM and is advisory on semantics, with deterministic policy and simulation remaining the hard gates; arbitrary `contract_call` operations are only partially checked (internal token spending and approvals are not fully verified by policy); builder prose is validated for structure, not for the truth of every sentence (transaction state in Activity is authoritative); a locally run stack still reaches model providers, RPCs, Etherscan and the web. See [docs/SECURITY_ANALYSIS.md](docs/SECURITY_ANALYSIS.md) for the review of these boundaries.

---

## 6. Process and configuration summary

`npm run http:minimal | http:planned` in `core/` starts: the core Node process (HTTP/WS, in-process agent runtime); the MCP server child (`MCP_COMMAND`, `MCP_ARGS`); a Python firewall worker (`FIREWALL_PYTHON_BIN`), plus a second firewall instance inside the MCP child for the `extract` tool; Anvil fork processes on demand (`SIMULATOR_ENABLED`, `SIMULATOR_FORK_URL`, `SIMULATOR_MAX_SESSIONS`); and, separately, the Vite frontend. Knobs are listed in the [README](README.md#compute--resource-usage).

---

## 7. Documentation index

### 7.1 Current specifications (`docs/spec/`)
| Document | Scope |
|---|---|
| [frontend.md](docs/spec/frontend.md) | Browser app, wallet connection, storage, protocols, known issues |
| [http-chat.md](docs/spec/http-chat.md) | HTTP/WebSocket server, chat service, authentication |
| [auth-and-sessions.md](docs/spec/auth-and-sessions.md) | Accounts, SIWE, sessions, policy unlock (new) |
| [firewall.md](docs/spec/firewall.md) | Input firewall and compute budget |
| [agents.md](docs/spec/agents.md) | Agent runtimes (`agents/`) |
| [planner-runtime.md](docs/spec/planner-runtime.md) | Planned runtime, planner, coordinator (new) |
| [reviewer-and-reviewed-execution.md](docs/spec/reviewer-and-reviewed-execution.md) | Fresh reviewer, host queue, reviewed publication (new) |
| [amount-conversion-and-swaps.md](docs/spec/amount-conversion-and-swaps.md) | `to_base_units`, exact arithmetic, Uniswap V3 swaps (new) |
| [phonebook-and-references.md](docs/spec/phonebook-and-references.md) | Contacts, reference gate, origins (new) |
| [attachments-and-document-extraction.md](docs/spec/attachments-and-document-extraction.md) | Uploads, OCR, extraction trust (new) |
| [autopay.md](docs/spec/autopay.md) | Autopay wallet, key hierarchy, executor |
| [mcp.md](docs/spec/mcp.md) | MCP server |
| [tools.md](docs/spec/tools.md) | Tool implementations |
| [orchestrator.md](docs/spec/orchestrator.md) | Orchestrator pipeline |
| [policy.md](docs/spec/policy.md) | Policy engine |
| [simulator.md](docs/spec/simulator.md) | Simulator, domain model, JSON contracts |
| [execution.md](docs/spec/execution.md) | Tickets, wallet execution, on-chain verification |
| [prompt_lifecycle_execution_lifecycle.md](docs/spec/prompt_lifecycle_execution_lifecycle.md) | Transaction pipeline and lifecycle |
| [data-layer.md](docs/spec/data-layer.md) | Config, logging, databases, repositories |

### 7.2 Other current documents (`docs/`)
| Document | Scope |
|---|---|
| [implementation-handover.md](docs/implementation-handover.md) | Current behavior of both runtimes and remaining work (authoritative for the branch) |
| [exact-amount-conversion.md](docs/exact-amount-conversion.md) | Exact decimal-to-base-unit design |
| [SECURITY_ANALYSIS.md](docs/SECURITY_ANALYSIS.md) | Security analysis (being written) |
| [Ethereum_Foundation.md](docs/Ethereum_Foundation.md) | Inter IIT Tech Meet 15.0 problem statement |

### 7.3 Historical or superseded
| Document | Status |
|---|---|
| [docs/execution.md](docs/execution.md) | Historical; first lines say current minimal behavior, legacy standalone tool details follow. Superseded by `docs/spec/execution.md` |
| [docs/orchestrator.md](docs/orchestrator.md) | Historical; superseded by `docs/spec/orchestrator.md` |
| [docs/simulator.md](docs/simulator.md) | Historical; superseded by `docs/spec/simulator.md` |
| [docs/integration-spec.md](docs/integration-spec.md) | Historical end-to-end spec from before the runtimes/reviewer; superseded by this file |
| [docs/single-agent-branch-changes.md](docs/single-agent-branch-changes.md) | Integration history through `5a0155a`; its ten-transaction limit and deferred-work notes are superseded by the handover |

### 7.4 Component READMEs
[core/README.md](core/README.md), [frontend/README.md](frontend/README.md) (parts stale, see frontend spec section 11), [agents/README.md](agents/README.md), [agents/openai-sdk/README.md](agents/openai-sdk/README.md), [agents/openai-sdk/src/minimal/README.md](agents/openai-sdk/src/minimal/README.md), [agents/openai-sdk/src/planned/README.md](agents/openai-sdk/src/planned/README.md), [core/src/mcp/mcp_tools/README.md](core/src/mcp/mcp_tools/README.md), [core/src/policy/README.md](core/src/policy/README.md), [contracts/README.md](contracts/README.md), [input_firewall/README.md](input_firewall/README.md) with `INPUT_PIPELINE_SPEC.md`, `ARCHITECTURE_TECH_STACK_AND_STORAGE.md`, `IMPLEMENTATION_AND_TESTING_GUIDE.md`. [ARCHITECTURE_DIAGRAMS.html](ARCHITECTURE_DIAGRAMS.html) holds earlier rendered diagrams.
