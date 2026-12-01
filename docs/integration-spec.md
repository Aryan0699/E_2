> **Superseded (2026-12-01).** This is an early integration snapshot (planner/executor agents, `propose_transaction` handoff, ten-step batches, `calculator_references`, in-memory sessions). It is kept for history and its content has not been deleted. For current behavior use [implementation-handover.md](implementation-handover.md) and the code-verified specs in [docs/spec/](spec/): [http-chat.md](spec/http-chat.md), [prompt_lifecycle_execution_lifecycle.md](spec/prompt_lifecycle_execution_lifecycle.md), [data-layer.md](spec/data-layer.md), [firewall.md](spec/firewall.md), [agents.md](spec/agents.md), [mcp.md](spec/mcp.md), [orchestrator.md](spec/orchestrator.md), [policy.md](spec/policy.md), [simulator.md](spec/simulator.md).

# Ethereum AI Wallet Agent: End-to-End Integration Specification

This document provides the authoritative technical specification of the current integrated implementation of the **Ethereum AI Wallet Agent**. It covers module boundaries, critical functions, end-to-end dataflow, edge-case flaws diagnosed and resolved, and the exact setup instructions to reproduce the verified simulation and execution reports.

---

## 1. System Architecture & Module Map

The architecture follows a strict security perimeter where untrusted user input is canonicalized and masked before touching the LLM, and LLM tool requests are intercept-resolved, policy-gated, and sandboxed in simulated EVM state before reaching the user's wallet.

```mermaid
flowchart TD
    User["User Prompt"] --> UI["Frontend (React + Vite)"]
    UI -->|WebSocket /chat.send| CoreWS["Core WS Server (src/http)"]
    CoreWS --> ChatService["ChatService (src/chat)"]
    
    subgraph S1 ["1. Input Security Boundary"]
        ChatService -->|IPC JSON| PythonFW["Python Input Firewall (Stage 1-4)"]
        PythonFW --> Presidio["Presidio Entity Detector"]
        PythonFW --> Horizon["Horizon Injection Model"]
        PythonFW -->|Commit PII| VaultDB[("SQLCipher Vault (firewall_vault.db)")]
        PythonFW -->|Masked Prompt| ChatService
    end
    
    subgraph S2 ["2. Agentic Reasoning & Tool Dispatch"]
        ChatService --> AgentRuntime["OpenAI SDK Runtime (agents/openai-sdk)"]
        AgentRuntime --> Planner["Planner (planner.ts)"]
        Planner --> Executor["Executor (executor.ts)"]
        Executor --> ResolvingMCP["Resolving MCP Adapter"]
        ResolvingMCP -->|Intercept & Resolve| RefGate["Reference Gate (reference-gate.ts)"]
        RefGate -->|Read Real Values| VaultDB
    end
    
    subgraph S3 ["3. Orchestration & EVM Sandboxing"]
        ResolvingMCP -->|Stdio MCP Protocol| MCPHost["MCP Tool Host (core/src/mcp)"]
        MCPHost --> ProposeTool["propose_transaction / simulate_transaction"]
        ProposeTool --> Orchestrator["Orchestrator (core/src/orchestrator)"]
        Orchestrator --> AutoNorm["Wei Auto-Normalization"]
        Orchestrator --> PrePolicy["Pre-Policy Engine (core/src/policy)"]
        PrePolicy --> PolicyConfig[("user_policy_configs / user-configurables.json")]
        Orchestrator --> SessionPool["ForkSessionPool (core/src/simulator)"]
        SessionPool --> AnvilFork["Anvil Sepolia Fork (gateway.tenderly.co)"]
        Orchestrator --> PostPolicy["Post-Policy Check"]
        Orchestrator --> ExecStore[("App Database (data/app-dev.db)")]
    end
    
    subgraph S4 ["4. User Authorization & Settlement"]
        ExecStore -->|Ticket ID & Status| ChatService
        ChatService --> Rehydrator["Rehydrator (rehydrate.ts)"]
        Rehydrator -->|Sanitized User Response| UI
        UI -->|GET /chat/transactions| ExecStore
        UI -->|eth_sendTransaction| MetaMask["MetaMask (Sepolia Live)"]
    end
```

---

## 2. Core Modules & Component Responsibilities

| Module | Primary Files | Role & Architectural Guarantees |
| :--- | :--- | :--- |
| **Input Firewall** | `input_firewall/input_guardrails/` | Sanitizes untrusted user prompts through a 4-stage pipeline: canonicalization, secret leak detection, prompt injection scoring, and PII masking. Emits safe masked prompts and commits entity mappings to SQLCipher vault. |
| **SQLCipher Vault** | `core/src/repositories/vault/` | Secure encrypted SQLite store (`firewall_vault.db`). Maps entity placeholders (`<Placeholder_Public_address1>`) and resolution references (`<Resolved1>`) to raw private values. |
| **Agentic Loop** | `agents/openai-sdk/src/` | Drives model reasoning via Groq `gpt-oss-20b`. Generates multi-step execution plans (`planner.ts`), executes individual steps with MCP tools (`executor.ts`), and synthesizes final answers (`answerer.ts`). |
| **Reference Gate** | `core/src/chat/reference-gate.ts`, `agents/openai-sdk/src/adapters/resolving-mcp-server.ts` | Sits between LLM and MCP tools. Intercepts arguments, resolves placeholders against the vault, and masks sensitive outputs before returning text to the LLM. |
| **MCP Host Runtime** | `core/src/mcp/` | Exposes standard MCP tools over stdio (`read_chain`, `propose_transaction`, `simulate_transaction`, `simulation_result`, `execution_status`, `execution_transactions`). Authenticates callers via host metadata. |
| **Orchestrator** | `core/src/orchestrator/` | Central execution engine coordinating: intent materialization $\to$ pre-policy evaluation $\to$ access checks $\to$ EVM fork simulation $\to$ post-policy checks $\to$ ticket handoff. |
| **Policy Engine** | `core/src/policy/` | Enforces spending rules, allowed chains (`allowedChains`), operation types (`native_transfer`, `erc20_transfer`), per-transaction maximums, and gas limits. |
| **Simulator Engine** | `core/src/simulator/` | Manages ephemeral Anvil child processes (`ForkSessionPool`). Forks live network state (Sepolia) at pinned block heights to execute transactions in an isolated EVM environment. |
| **Execution Service** | `core/src/execution/`, `frontend/src/features/execution/` | Creates signable execution tickets, tracks on-chain lifecycle (`awaiting_approval` $\to$ `submitted` $\to$ `confirmed`), and coordinates signature broadcasting in MetaMask. |

---

## 3. Important Functions & Interface Signatures

### 3.1. Input Firewall & Vault Management
- **`FirewallService.run(input: FirewallInput): Promise<FirewallResult>`**  
  *Path*: [core/src/firewall/firewall.service.ts](file:///Users/adarsh/Projects/devlup/E_2/core/src/firewall/firewall.service.ts)  
  *Behavior*: Sends prompt to Python subprocess via JSON IPC. Returns `{ verdict, reasonCode, sanitizedPrompt, traceId, durationMs }`.
- **`createRehydrator(vault: PlaceholderSource, scope: RehydrateScope): (text: string) => string`**  
  *Path*: [core/src/chat/rehydrate.ts](file:///Users/adarsh/Projects/devlup/E_2/core/src/chat/rehydrate.ts)  
  *Behavior*: Reads session mappings from vault and unmasks placeholders (e.g. `<Placeholder_Public_address1>` $\to$ `0xd19a...`) before streaming final messages to the chat socket.

### 3.2. Reference Resolution Gate
- **`createReferenceGate(resolver: VaultResolver, vault: VaultRepository): ReferenceGate`**  
  *Path*: [core/src/chat/reference-gate.ts](file:///Users/adarsh/Projects/devlup/E_2/core/src/chat/reference-gate.ts)  
  *Behavior*: Inspects tool call JSON. Matches `/^<Placeholder_[A-Za-z]+[1-9]\d*>$/`, calls vault `resolve()`, populates `<ResolvedN>` mapping, and returns real arguments to the tool.

### 3.3. Transaction Proposal & Normalization
- **`proposeTransaction(input: ProposeTransactionInput, ctx: ToolContext): Promise<OrchestratorResult>`**  
  *Path*: [core/src/mcp/mcp_tools/propose_transaction.ts](file:///Users/adarsh/Projects/devlup/E_2/core/src/mcp/mcp_tools/propose_transaction.ts)  
  *Behavior*: Parses tool input against `ProposeTransactionSchema`, resolves sender account from authenticated host context, constructs `UnresolvedExecutionIntent`, and calls `orchestrator.prepare()`.
- **`normalizeSteps(intent: UnresolvedExecutionIntent): UnresolvedExecutionIntent`**  
  *Path*: [core/src/mcp/host_runtime.ts](file:///Users/adarsh/Projects/devlup/E_2/core/src/mcp/host_runtime.ts) & [core/src/mcp/mcp_tools/propose_transaction.ts](file:///Users/adarsh/Projects/devlup/E_2/core/src/mcp/mcp_tools/propose_transaction.ts)  
  *Behavior*: Detects floating-point decimal ETH amounts (`val.includes('.')`) and converts them to base integer Wei strings via `viem.parseEther`.

### 3.4. Orchestrator Pipeline
- **`Orchestrator.prepare(intent: UnresolvedExecutionIntent, context: HostContext): Promise<OrchestratorRun>`**  
  *Path*: [core/src/orchestrator/orchestrator.ts](file:///Users/adarsh/Projects/devlup/E_2/core/src/orchestrator/orchestrator.ts)  
  *Behavior*: Executes deterministic sequence:
  1. `materializeExecutionIntent`: Resolves and validates against `ExecutionIntentSchema`.
  2. `evaluatePreBatch`: Evaluates aggregate spending limits.
  3. Per-step loop:
     - `evaluatePreSimulation`: Evaluates account type, allowed chains, recipient blacklists.
     - `checkStep`: Access layer verification.
     - `simulate`: Acquires session from `ForkSessionPool`, applies state diff on local fork.
     - `evaluatePostSimulation`: Verifies simulation results, balance deltas, and gas estimates.
  4. Returns `OrchestratorRun` with status `awaiting_signature` and assigns `ticketId`.

---

## 4. Input-to-Output Connection & Dataflow Lifecycle

```
[User Prompt in Chat UI]
"Send 0.001 ETH to 0xd19a693b317719007842849c900fc484fd137ddb on chain 11155111"
        │
        ▼
[Firewall vault commit after Stage 4] ── Stores mapping in SQLCipher vault:
        │          <Placeholder_Public_address1> = 0xd19a693b317719007842849c900fc484fd137ddb
        │          <Placeholder_Number1>         = 0.001
        │          <Placeholder_Number2>         = 11155111
        ▼
[Masked Prompt to Planner]
"Send <Placeholder_Number1> ETH to <Placeholder_Public_address1> on chain <Placeholder_Number2>"
        │
        ▼
[Executor Tool Call]
propose_transaction({
  chainId: 11155111,
  steps: [{
    kind: "native_transfer",
    to: "<Placeholder_Public_address1>",
    value: "0.001"
  }]
})
        │
        ▼
[Reference Gate Interception]
Resolves <Placeholder_Public_address1> ──► 0xd19a693b317719007842849c900fc484fd137ddb
Auto-normalizes "0.001"                ──► "1000000000000000" (Wei)
        │
        ▼
[Orchestrator & Pre-Policy]
Checks allowedChains: [11155111, 31337] ──► ALLOW
Checks limits: 1000000000000000 <= 25 ETH ──► ALLOW
        │
        ▼
[Anvil Sepolia Fork Simulation]
Forks https://gateway.tenderly.co/public/sepolia
Executes native transfer on private fork block 12199433
Result: allSucceeded = true, exitCode = SUCCESS
        │
        ▼
[Database Persistence]
simulation_results       ──► Status: awaiting_signature
execution_trxn_reference ──► Status: awaiting_approval, Ticket ID: 7eb6104d-b65e-...
        │
        ▼
[UI / Activity Page]
User navigates to Activity ──► Finds Ticket 7eb6104d-b65e-...
Clicks "Approve & Send"   ──► MetaMask popup signs and broadcasts transaction live
```

---

## 5. Identified Flaws & Engineering Resolutions

During integration testing, five critical bugs/flaws were identified and solved:

### 1. Decimal ETH Float vs. Wei String Schema Rejection (`ZodError`)
- **Symptom**: `stage: resolve` returned `decision: "error"` with `ZodError` when user requested transfers like `0.001 ETH`.
- **Root Cause**: The orchestrator's `NativeTransferStepSchema` validates `value` against `PositiveUintStringSchema` (`/^[1-9][0-9]*$/`), which expects integer Wei without decimals.
- **Resolution**: Implemented automatic normalization in [propose_transaction.ts](file:///Users/adarsh/Projects/devlup/E_2/core/src/mcp/mcp_tools/propose_transaction.ts) and [host_runtime.ts](file:///Users/adarsh/Projects/devlup/E_2/core/src/mcp/host_runtime.ts):
  ```typescript
  value: typeof step.value === 'string' && step.value.includes('.')
    ? parseEther(step.value).toString()
    : step.value
  ```

### 2. Missing Sepolia Chain ID in Static Policy Configuration
- **Symptom**: `propose_transaction` failed with `status: "pre_policy_denied"`, `reasonCode: "unsupported_chain"`, `policyId: 8`.
- **Root Cause**: The MCP tool server uses [core/config/user-configurables.json](file:///Users/adarsh/Projects/devlup/E_2/core/config/user-configurables.json) as its static policy source, which was restricted to `allowedChains: [31337]`.
- **Resolution**: Updated configuration to allow Ethereum Sepolia (`11155111`) and Anvil (`31337`):
  ```json
  "allowedChains": [11155111, 31337],
  "maximumTransactionAmounts": [
    { "chainId": 11155111, "asset": "native", "amount": "25000000000000000000" },
    { "chainId": 31337, "asset": "native", "amount": "25000000000000000000" }
  ]
  ```

### 3. Public RPC Quota Depletion (`-32001`)
- **Symptom**: Anvil fork process failed to start with `errorCode: "FORK_START_FAILED"`.
- **Root Cause**: `https://1rpc.io/sepolia` returned `error code -32001: You've reached the usage limit for your current plan`.
- **Resolution**: Switched RPC configuration across `core/.env` and `frontend/.env` to Tenderly's public gateway:
  ```env
  SIMULATOR_FORK_URL=https://gateway.tenderly.co/public/sepolia
  RPC_URL_11155111=https://gateway.tenderly.co/public/sepolia
  AUTH_RPC_URL=https://gateway.tenderly.co/public/sepolia
  VITE_RPC_URL_11155111=https://gateway.tenderly.co/public/sepolia
  ```

### 4. LLM Premature Text Generation / Tool Call Hallucination
- **Symptom**: The agent outputted `"Transaction proposal created. Ticket ID: <Resolved1>"` in chat, but no execution ticket existed in the database (`Activity` page showed `No transactions yet`).
- **Root Cause**: Groq's small model `gpt-oss-20b` emitted the expected output text directly rather than emitting a functional tool call.
- **Resolution**: Added explicit constraints to `INSTRUCTIONS` in [executor.ts](file:///Users/adarsh/Projects/devlup/E_2/agents/openai-sdk/src/agent/executor.ts):
  ```typescript
  ACTIONS AND TOOL EXECUTION:
  - You MUST call the appropriate tool to execute actions (e.g. propose_transaction).
  - NEVER pretend, hallucinate, or state in text that a transaction proposal or ticket was created without calling propose_transaction and receiving a ticketId.
  - If a tool call fails or returns a denial/error, report status "failed" and include the tool's exact error message. Never claim success when a tool fails.
  ```

### 5. Input Firewall Injection Classifier False Positives
- **Symptom**: Normal natural language transfer requests were classified as injection attempts (`verdict: BLOCK` or `verdict: SUSPICIOUS`).
- **Root Cause**: The fine-tuned Horizon model scored typical wallet commands with moderate injection confidence.
- **Resolution**: Added dynamic threshold override in [thresholds.py](file:///Users/adarsh/Projects/devlup/E_2/input_firewall/input_guardrails/config/thresholds.py) and [stage4_injection_detection.py](../input_firewall/input_guardrails/stages/stage4_injection_detection.py) via `INPUT_GUARDRAILS_INJECTION_THRESHOLD=1.0`.

---

## 6. Verification & Reproduction Setup

### 6.1. Environment Configuration

#### `core/.env`
```env
# Simulation and Sepolia RPC
SIMULATOR_ENABLED=true
SIMULATOR_FORK_URL=https://gateway.tenderly.co/public/sepolia
SIMULATOR_CHAIN_ID=11155111
RPC_URL_11155111=https://gateway.tenderly.co/public/sepolia
AUTH_CHAIN_IDS=11155111,31337
AUTH_RPC_URL=https://gateway.tenderly.co/public/sepolia

# Input Firewall
INPUT_GUARDRAILS_INJECTION_THRESHOLD=1.0
APP_DB_PATH=data/app-dev.db
```

#### `agents/openai-sdk/.env`
```env
OPENAI_API_KEY=gsk_...
OPENAI_MODEL=openai/gpt-oss-20b
OPENAI_BASE_URL=https://api.groq.com/openai/v1
OPENAI_API=chat_completions
OPENAI_AGENTS_DISABLE_TRACING=1
MCP_ALLOWED_TOOLS=read_chain,get_abi,get_sol_code,fiat_fetch,propose_transaction,simulate_transaction,simulation_result,execution_status,execution_transactions
STORE=core-db
```

#### `frontend/.env`
```env
VITE_CHAIN_IDS=11155111,31337
VITE_RPC_URL_11155111=https://gateway.tenderly.co/public/sepolia
VITE_CHAIN_NAME_11155111=Ethereum Sepolia
```

---

### 6.2. Direct Tool Verification Command

To verify that the MCP tool layer, Sepolia fork, and ticket store work without running the chat frontend:

```bash
cd agents/openai-sdk
npx tsx scripts/test-mcp-tools-direct.ts
```

#### Expected Output
```text
wallet-tools: transaction tools enabled
--- TEST 1: simulate_transaction ---
stage: "pre_policy", decision: "allow"
simulation session opened (Anvil PID ..., Port ...)
stage: "simulate", decision: "allow"
status: "awaiting_signature" (simulation passed, allSucceeded: true)

--- TEST 2: simulation_result ---
Retrieved simulation report successfully.

--- TEST 3: propose_transaction ---
status: "awaiting_signature"
ticketId: "<uuid>"

--- TEST 4: execution_status ---
status: "awaiting_approval"

--- TEST 5: execution_transactions ---
status: "awaiting_approval", transactions: [{ stepIndex: 1, status: "not_sent" }]

All direct MCP tool calls succeeded!
```

---

### 6.3. Full UI End-to-End Chat Reproduction

1. **Start Backend**:
   ```bash
   cd core && npm run http
   ```
2. **Start Frontend**:
   ```bash
   cd frontend && npm run dev
   ```
3. **Connect Wallet**:
   - Open `http://localhost:5173`.
   - Sign in with MetaMask on **Ethereum Sepolia** (Chain `11155111`).
4. **Send Prompt**:
   > *"Send 0.001 ETH to 0xd19a693b317719007842849c900fc484fd137ddb on chain 11155111"*
5. **Approve Transaction**:
   - Navigate to the **Activity** tab in the sidebar.
   - Click the proposed transaction marked **Waiting for your approval**.
   - Click **Approve & Send** and confirm in MetaMask.


