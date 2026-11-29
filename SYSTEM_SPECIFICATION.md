# Technical Specification & System Architecture Document
**Target System:** `mcp_tools` (Web3 Agentic Wallet, Input Firewall, and Execution Engine)

---

## 1. Executive Summary & Architecture Overview

The system is a secure, verifiable Web3 Agentic execution platform. It allows users to prompt an LLM agent with natural-language instructions (e.g., *"Send 50 USDC to vitalik.eth"*, *"Check balance of 0x..."*), safely shields sensitive data and secrets via an AI/NLP **Input Firewall**, plans and evaluates tasks with an **OpenAI Agent Orchestrator**, validates guardrails through a deterministic **Policy Engine**, tests execution on private local **Anvil EVM Simulation Forks**, and coordinates user confirmation and on-chain verification through **Execution Tickets** via a React frontend.

```mermaid
flowchart TD
    subgraph ClientLayer["1. Client & User Interface"]
        UI["Frontend (React + Vite + Wagmi)\n(/frontend)"]
    end

    subgraph CoreDaemon["2. Core Backend (TypeScript Daemon)"]
        HTTP["HTTP API & WebSocket Server\n(src/http)"]
        ChatSvc["Chat Service & Reference Gate\n(src/chat)"]
        PolicyEngine["Deterministic Policy Engine\n(src/policy)"]
        Simulator["Anvil Simulator Service\n(src/simulator)"]
        ExecSvc["Execution Service & Runtime\n(src/execution)"]
        VaultRepo["Vault & Phonebook Repositories\n(src/repositories)"]
        SQLCipher["SQLCipher Encrypted DB (app.db)\n(src/connectors/sqlcipher)"]
        FWSupervisor["Firewall Supervisor (PythonWorker)\n(src/firewall)"]
    end

    subgraph PythonFirewall["3. Input Guardrails Subprocess (Python 3.11-3.14)"]
        Worker["input_guardrails.worker (stdio)"]
        Stage1["Stage 1: Decoding & Canonicalization"]
        Stage2["Stage 2: Secret & Key Detection (BLOCK)"]
        Stage4P["Stage 4 Pre: Entity Detection (Presidio NER)"]
        Stage3["Stage 3: Horizon Injection Classification (PyTorch)"]
        Stage4C["Stage 4 Commit: Placeholders Allocation"]
    end

    subgraph AgentRuntime["4. Agent Subsystem (OpenAI SDK / LangGraph)"]
        Orchestrator["Agent Orchestrator\n(src/orchestrator.ts)"]
        Planner["Planner Agent (LLM, No tools)"]
        Executor["Executor Agent (LLM + MCP tools)"]
        Answerer["Answerer Agent (LLM, No tools)"]
        StdioAdapter["StdioToolProvider (@openai/agents)"]
    end

    subgraph MCPServerProcess["5. MCP Tools Server Process (Node.js)"]
        MCPServer["MCP Server (server.ts)\nStdio Transport"]
        ChainTools["read_chain, get_abi, get_sol_code, fiat_fetch"]
        TxTools["build_txn, build_smart_txn"]
    end

    subgraph SimulationEnv["6. Isolated Fork Simulation"]
        AnvilFork["Private Anvil Node\n(Local Port Fork per Request)"]
    end

    subgraph ExternalWeb3["7. External Web3 Infrastructure"]
        EVM["Live EVM RPC Nodes\n(Alchemy / Infura)"]
        Etherscan["Block Explorers / Etherscan API"]
    end

    %% Flow Connections
    UI <-->|HTTP REST & WebSocket (JSON)| HTTP
    HTTP --> ChatSvc
    HTTP --> ExecSvc
    ChatSvc --> FWSupervisor
    
    %% Stdio IPC link 1
    FWSupervisor <-->|stdio NDJSON IPC\n(Bidirectional RPC)| Worker
    Worker --> Stage1 --> Stage2 --> Stage4P --> Stage3 --> Stage4C
    Stage4C -.->|RPC request: vault.resolve| FWSupervisor
    FWSupervisor <--> VaultRepo
    VaultRepo <--> SQLCipher

    %% Agent Invocation
    ChatSvc --> Orchestrator
    Orchestrator --> Planner --> Executor --> Answerer
    Executor --> StdioAdapter

    %% Stdio IPC link 2
    StdioAdapter <-->|stdio JSON-RPC (MCP)| MCPServer
    MCPServer --> ChainTools & TxTools

    %% Policy & Simulation Pipeline
    Orchestrator -->|Proposed Intent| PolicyEngine
    PolicyEngine -->|Pre-policy checks OK| Simulator
    Simulator <-->|HTTP JSON-RPC\n(Fork RPC)| AnvilFork
    AnvilFork -.->|Fork state from| EVM
    Simulator -->|SimulationReport (Gas, Asset Diff)| PolicyEngine
    PolicyEngine -->|Post-policy validation OK| ExecSvc

    %% External Network Links
    ChainTools <-->|HTTP JSON-RPC| EVM
    ChainTools <-->|HTTPS REST| Etherscan
```

---

## 2. Communication Boundaries: HTTP / WebSocket vs. Stdio IPC

A clear separation of transport protocols is enforced to uphold security, isolation, and least-privilege boundaries:

| Boundary / Link | Protocol & Format | Transport | Why this Transport is Chosen |
|---|---|---|---|
| **Frontend $\leftrightarrow$ Core Backend** | HTTP REST & WebSocket (WSS) | TCP / Network Socket | Standard browser-to-backend communication. WebSockets handle live chat streaming, approval requests, and execution ticket status updates. |
| **Core Backend $\leftrightarrow$ Python Firewall** | Bidirectional NDJSON RPC | **`stdio` (stdin / stdout)** | Subprocess sandboxing. Python never accesses DB or network directly; it communicates strictly via structured newline-delimited JSON over stdio streams. Python sends `vault.resolve` back to TypeScript through stdout, and TypeScript returns placeholders via stdin. |
| **Agent Runtime $\leftrightarrow$ MCP Tools Server** | Model Context Protocol (MCP JSON-RPC 2.0) | **`stdio` (stdin / stdout)** | Subprocess isolation. The MCP server runs as a separate Node.js process (`server.ts`). Child process does NOT inherit parent LLM keys. All tools are invoked over standard input/output. |
| **Simulator Service $\leftrightarrow$ Anvil Node** | JSON-RPC 2.0 (Anvil RPC) | **HTTP (Localhost TCP port)** | Communicates with an ephemeral, locally spawned Anvil process fork (`anvil --fork-url <RPC> -p <free_port>`). |
| **Core MCP Tools $\leftrightarrow$ EVM Blockchains** | JSON-RPC 2.0 (e.g. `eth_call`, `eth_getBalance`) | **HTTP / HTTPS** | Interacting with blockchain RPC providers (e.g., Infura, Alchemy) via `viem`. |
| **Core MCP Tools $\leftrightarrow$ Etherscan / Fiat APIs** | REST JSON | **HTTPS** | Contract ABI retrieval (`api.etherscan.io`) and exchange rate lookups (`CoinGecko/CoinCap`). |

---

## 3. Detailed Module Breakdown & Functions

### Module A: `core/src/firewall` (Supervisor & Protocol Bridge)
* **Purpose**: Manages lifecycle of Python input guardrail worker, handles bidirectional NDJSON communication, and bridges entity resolution into the SQLCipher encrypted vault.
* **Key Files**: `pythonWorker.ts`, `firewall.service.ts`, `vaultBridge.ts`, `ndjson.ts`, `protocol.ts`
* **Key Functions**:
  - `PythonWorker.start()`: Spawns the Python process (`python -m input_guardrails.worker`), verifies readiness handshake (`ready` event), and hooks stdio streams.
  - `PythonWorker.request(method, params, timeout)`: Sends an NDJSON request to worker via `stdin` and registers a timeout promise pending response from `stdout`.
  - `VaultBridge.resolve(params)`: Handler invoked when the Python worker issues a `vault.resolve` RPC. Calls `VaultRepository.resolveMappings()` inside an atomic transaction and returns mapped placeholders (`<Placeholder_Eth_address1>`).
  - `FirewallService.run(request)`: High-level entry point validating input, forwarding it to `PythonWorker`, and returning `FirewallResult` (`ALLOW`, `SUSPICIOUS`, or `BLOCK`).

---

### Module B: `input_firewall/input_guardrails` (Python Guardrail Engine)
* **Purpose**: Multi-stage detection pipeline sanitizing prompts, detecting leaked private keys/secrets, preventing prompt injections, and masking PII/crypto entities.
* **Key Files**: `worker.py`, `core/pipeline.py`, `stages/stage1_canonicalization.py`, `stages/stage2_secret_detection.py`, `stages/stage3_injection_detection.py`, `stages/stage4_entity_replacement.py`
* **Key Functions**:
  - `run_pipeline(prompt, session_id, user_id)`: Orchestrates the sequential pipeline stages.
  - `stage1_canonicalize(text)`: Decodes obfuscated encodings (Base64, hex, zero-width spaces, Unicode homoglyphs).
  - `stage2_detect_secrets(canonical_text)`: Scans for raw EVM private keys (`0x[a-fA-F0-9]{64}`), seed phrases (BIP-39 wordlists), and API keys. Returns immediate `BLOCK` on violation.
  - `stage4_prepare_masking(canonical_text)`: Runs Microsoft Presidio + spaCy NER to identify crypto addresses, ENS names, amounts, and dates; creates masked views.
  - `stage3_classify_injection(masked_text)`: Uses local PyTorch model (`Horizon-Labs/prompt-injection-guard-base`) to score injection probability on masked views.
  - `stage4_commit_replacements()`: Sends `vault.resolve` via stdio RPC to Core TypeScript daemon to allocate persistent placeholders, returning the final sanitized prompt.

---

### Module C: `agents/openai-sdk` (Agent Planning & Orchestration)
* **Purpose**: Consumes sanitized prompt, formulates an execution plan, executes tools via MCP, and summarizes findings or requests clarification.
* **Key Files**: `orchestrator.ts`, `agent/planner.ts`, `agent/executor.ts`, `agent/answerer.ts`, `adapters/stdio-tool-provider.ts`
* **Key Functions**:
  - `Orchestrator.run(prompt, context)`: Controls the three-step lifecycle:
    1. Loads prior messages from `StateStore`.
    2. Runs `Planner` to generate execution steps.
    3. Runs `Executor` on steps needing MCP tools.
    4. Runs `Answerer` to construct final conversational reply.
  - `Planner.plan(prompt)`: Formulates discrete actionable steps without tools; detects ambiguities and generates `clarifying_question`.
  - `Executor.executeStep(step)`: Runs allowlisted MCP tools (e.g., `read_chain`, `fiat_fetch`) to acquire context or build parameters.
  - `StdioToolProvider.connect()` / `listTools()`: Spawns the MCP server via `MCPServerStdio` and applies a strict static tool filter (`MCP_ALLOWED_TOOLS`).

---

### Module D: `core/src/mcp` & `core/src/tools` (MCP Server & Tool Definitions)
* **Purpose**: Core tool registry exposing EVM capabilities over Model Context Protocol.
* **Key Files**: `mcp/server.ts`, `mcp/registry.ts`, `tools/read_chain_tool`, `tools/get_abi`, `tools/fiat_fetch.ts`, `tools/transaction_tools.ts`
* **Key Functions**:
  - `read_chain(args)`: Low-level blockchain state queries via Viem (`readContract`, `getBalance`, `getStorageAt`, `getLogs`).
  - `get_abi(contractAddress, chainId)`: Retrieves verified smart contract ABI from Etherscan/Blockscan.
  - `get_sol_code(contractAddress, chainId)`: Fetches verified Solidity source code.
  - `fiat_fetch(tokenSymbol)`: Retrieves live USD spot price for crypto assets.
  - `build_txn(to, value, data)` / `build_smart_txn(contract, method, args)`: Drafts unsigned execution intents validated against policy schemas.

---

### Module E: `core/src/policy` (Deterministic Policy Engine)
* **Purpose**: Enforces strict financial limits, allowed chains, recipient whitelists (phone-book), and gas caps before transactions reach wallet signing.
* **Key Files**: `policy/index.ts`, `policy/pre-policy.ts`, `policy/post-policy.ts`, `policy/batch-limits.ts`, `policy/policy_validator.ts`
* **Key Functions**:
  - `evaluatePrePolicy(intent, userPolicy, context)`: Validates static parameters before simulation:
    - Verifies allowed Chain ID, valid account & recipient addresses.
    - Enforces prompt caps, 24-hour spending caps, and 30-day spending limits across user wallets.
    - Checks address against blocked list and phonebook entries.
  - `evaluatePostPolicy(intent, simulationReport, userPolicy)`: Validates runtime behavior after Anvil fork simulation:
    - Inspects maximum gas costs and gas report validity.
    - Verifies balance change / asset difference matches the user's intent.

---

### Module F: `core/src/simulator` (Anvil Fork Simulation Engine)
* **Purpose**: Performs dry-run simulations of proposed transactions in an isolated local Anvil fork before presenting them to the user.
* **Key Files**: `simulator/simulator.service.ts`, `simulator/chain-fork.ts`, `simulator/session-pool.ts`, `simulator/state-cache.ts`
* **Key Functions**:
  - `AnvilForkProcess.spawn(rpcUrl)`: Spawns an ephemeral `anvil` process on a dynamically allocated free port, forking the target EVM chain state.
  - `SimulatorService.simulate(intent)`: Executes transaction against the local fork using Viem test/wallet clients.
  - `generateSimulationReport()`: Outputs state changes, asset diffs, event logs, and gas consumption into a validated `SimulationReport`.
  - `SessionPool.recycle()`: Cleans up ephemeral fork processes and state caches after evaluation completes.

---

### Module G: `core/src/chat` & `core/src/execution` (Execution Pipeline & Rehydration)
* **Purpose**: Coordinates the handoff from agent responses to user approval and on-chain execution.
* **Key Files**: `chat/chat.service.ts`, `chat/reference-gate.ts`, `chat/vault-resolver.ts`, `execution/execution.service.ts`, `execution/viem-verifier.ts`
* **Key Functions**:
  - `ReferenceGate.rehydrate(sanitizedText)`: Swaps `<Placeholder_Eth_address1>` back to original addresses (`0x123...`) before sending to user review or execution verification.
  - `ExecutionService.createTicket(intent)`: Creates an `ExecutionTicket` containing transaction details, simulation results, and required signatures.
  - `ViemVerifier.verify(txHash, expectedTicket)`: Watches the blockchain via Viem to confirm that the mined transaction matches ticket parameters exactly (recipient, amount, calldata).

---

### Module H: `core/src/http` & WebSocket (`/src/http`)
* **Purpose**: Exposes authenticated REST endpoints and WebSocket channels for the frontend.
* **Key Files**: `http/server.ts`, `http/app.ts`, `http/routes/*.routes.ts`, `http/ws/ws-server.ts`, `http/controllers/auth.controller.ts`
* **Key Functions**:
  - `createApp()`: Configures Express app with helmet, CORS, body parsers, and route mounts (`/auth`, `/policy`, `/phonebook`, `/transactions`).
  - `attachWebSocket(httpServer)`: Mounts WebSocket server managing authenticated bidirectional subscriptions (`chat:message`, `chat:chunk`, `ticket:proposed`, `ticket:signed`).
  - `AuthController.login()` / `verifySiwe()`: Handles Sign-In with Ethereum (SIWE / ERC-4361) and password authentication, issuing scoped JWTs.

---

## 4. End-to-End Request Lifecycle & Sequence Flow

```mermaid
sequenceDiagram
    autonumber
    actor User as User (Frontend)
    participant CoreHTTP as Core HTTP / WS Server
    participant Chat as ChatService & Gate
    participant PyWorker as Python Worker (stdio)
    participant Vault as Vault Repo (SQLCipher)
    participant Agent as Agent Orchestrator
    participant MCP as MCP Server (stdio)
    participant Policy as Policy Engine
    participant Sim as Anvil Simulator
    participant Chain as EVM Blockchain

    User->>CoreHTTP: Submit Prompt (WS: chat:send)
    CoreHTTP->>Chat: processUserMessage(rawPrompt)
    Chat->>PyWorker: NDJSON: process(prompt, session_id)
    Note over PyWorker: Stage 1: Canonicalize<br/>Stage 2: Secret Check<br/>Stage 4: Detect Entities
    PyWorker->>Chat: RPC: vault.resolve(detectedEntities)
    Chat->>Vault: Atomic BEGIN IMMEDIATE & Insert
    Vault-->>Chat: Placeholders allocated
    Chat-->>PyWorker: RPC Response: {placeholders}
    Note over PyWorker: Stage 3: Horizon Injection Model<br/>Stage 4: Build Sanitized Prompt
    PyWorker-->>Chat: FirewallResult (ALLOW, sanitizedPrompt)
    
    Chat->>Agent: Orchestrator.run(sanitizedPrompt)
    Agent->>Agent: Planner builds steps
    Agent->>MCP: Call tool (read_chain, fiat_fetch) via stdio
    MCP->>Chain: JSON-RPC (eth_call / getBalance) via HTTP
    Chain-->>MCP: Raw balance / storage
    MCP-->>Agent: Tool result
    Agent->>Agent: Answerer builds proposal
    Agent-->>Chat: ExecutionIntent proposed
    
    Chat->>Vault: Rehydrate placeholders -> real values
    Chat->>Policy: evaluatePrePolicy(intent)
    Policy-->>Chat: Pre-policy PASS
    
    Chat->>Sim: simulate(intent)
    Note over Sim: Spawns ephemeral Anvil fork on free port
    Sim->>Sim: Dry run tx & record asset diffs + gas
    Sim-->>Chat: SimulationReport
    
    Chat->>Policy: evaluatePostPolicy(intent, SimulationReport)
    Policy-->>Chat: Post-policy PASS
    
    Chat-->>CoreHTTP: ExecutionTicket prepared
    CoreHTTP-->>User: WS: ticket:proposed (Review & Sign in Wallet)
```

---

## 5. Security & Isolation Invariants

1. **Database Isolation**: The Python process **never opens SQLite/SQLCipher files**. Database access is strictly owned by Core TypeScript connector (`connectors/sqlcipher`).
2. **Environment & Key Segregation**: The Agent process spawns MCP servers with stripped environments. The `OPENAI_API_KEY` is kept in the agent process and **never forwarded** to the MCP server.
3. **Double Redaction & Leak Protection**: Secrets are detected at Stage 2 of the firewall before entity detection or LLM exposure. Audit logs are metadata-only (no raw prompt/keys recorded).
4. **Pre- and Post-Simulation Policy Gates**: No transaction can be proposed to the user without passing deterministic spending caps, phone-book verification, and Anvil private fork simulation.
5. **Human-in-the-Loop Verification**: Agents can only propose `ExecutionIntent` schemas; actual blockchain broadcast requires client wallet signatures (Metamask/Rabby/Wagmi) checked against `ExecutionTickets`.
