# Agent runtimes (`agents/`)

## 1. Purpose & scope

`agents/` holds the reasoning runtimes that turn a (firewall-sanitized) chat message into an answer or a wallet handoff. One package is implemented: `agents/openai-sdk` (`@wallet-agent/openai-sdk`), built on the OpenAI Agents SDK (`@openai/agents` 0.22.0). Core's HTTP server loads it in-process through a dynamic `import()` of the module named by `CHAT_AGENT_MODULE` and talks to it only through the `ChatAgentRuntime` port in [core/src/chat/agent-runtime.ts](../../core/src/chat/agent-runtime.ts) (types only; core never imports agent code statically). The runtime reaches tools through core's MCP server ([mcp.md](mcp.md)), spawned as a stdio child process, and keeps run state in core's encrypted application DB.

**History note.** Commit `13ab463` removed the original planner → executor → answerer pipeline (`orchestrator.ts`, `agent/{planner,executor,answerer}.ts`, `chat-runtime.ts`, `cli.ts`, `index.ts`, the step scripts and `offline-checks.ts`). The current code has two chat runtimes that share one builder and one reviewer:

| Runtime | Entry module | Script (`core/`) | Shape |
|---|---|---|---|
| **minimal** (default code path) | [minimal/chat-runtime.ts](../../agents/openai-sdk/src/minimal/chat-runtime.ts) | `npm run http:minimal` (or `npm run http` with default `CHAT_AGENT_MODULE`) | One tool-using **builder** agent per request, plus a fresh **reviewer** call per simulated attempt |
| **planned** | [planned/chat-runtime.ts](../../agents/openai-sdk/src/planned/chat-runtime.ts) | `npm run http:planned` | Tool-free **planner**, a code **coordinator** running the same builder/reviewer per subtask, persistent workflow ([planner-runtime.md](planner-runtime.md)) |

There is no answerer model call: the builder's final JSON text is shown to the user (validated, with receipts controlling status), and the planned coordinator closes with a fixed sentence without an LLM call.

**Naming.** The agent's "runtime" is not `core/src/orchestrator/`, which is core's deterministic policy/simulation pipeline. The agent reaches that pipeline only through MCP tools (`simulate_transaction`, previously `propose_transaction`) and the reviewed-execution host code ([reviewer-and-reviewed-execution.md](reviewer-and-reviewed-execution.md)).

`agents/langgraph/` and `agents/conformance/` are placeholders (3-line READMEs, no code). `agents/planner_executor/` is an empty directory. [agents/README.md](../../agents/README.md) still describes `openai-sdk/` as "planner-executor"; it predates this layout.

Related specs: [planner-runtime.md](planner-runtime.md), [reviewer-and-reviewed-execution.md](reviewer-and-reviewed-execution.md), [amount-conversion-and-swaps.md](amount-conversion-and-swaps.md), [mcp.md](mcp.md), [tools.md](tools.md), [http-chat.md](http-chat.md), [firewall.md](firewall.md).

| File | Lines | Role |
|---|---|---|
| [agents/README.md](../../agents/README.md) | 8 | Index (stale wording, see above) |
| [openai-sdk/README.md](../../agents/openai-sdk/README.md) | 14 | Pointer to the handover doc, start commands |
| [openai-sdk/package.json](../../agents/openai-sdk/package.json) | 32 | ESM package; scripts `typecheck`, `test:minimal`, `test:planned`; deps `@openai/agents` 0.22.0, `openai` 7.57.0, `@modelcontextprotocol/sdk` 1.32.2, `better-sqlite3`, `zod` 4.6.7 |
| [openai-sdk/tsconfig.json](../../agents/openai-sdk/tsconfig.json) | 17 | Strict, `noEmit` (run via `tsx`) |
| [openai-sdk/.env.example](../../agents/openai-sdk/.env.example) | 40 | Template for `agents/openai-sdk/.env` |
| [src/config.ts](../../agents/openai-sdk/src/config.ts) | 139 | Only reader of env; zod `EnvSchema` → `AppConfig`; `withHostSession`, `requireApiKey` |
| [src/flow-log.ts](../../agents/openai-sdk/src/flow-log.ts) | 39 | `flowLog` (stderr, 300-char fields), `errorFields`, `toolResultFields` |
| [src/shared/chat-runtime.ts](../../agents/openai-sdk/src/shared/chat-runtime.ts) | 75 | Shared startup `createConfiguredRuntime(deps, RuntimeDefinition)` |
| [src/minimal/chat-runtime.ts](../../agents/openai-sdk/src/minimal/chat-runtime.ts) | 10 | Minimal entry |
| [src/minimal/runtime.ts](../../agents/openai-sdk/src/minimal/runtime.ts) | 104 | Minimal request lifecycle: per-chat lock, `/cancel`, clarification wait/resume/expire, wallet/chain/mode marker |
| [src/minimal/agent.ts](../../agents/openai-sdk/src/minimal/agent.ts) | 285 | Builder: `createWalletAgent`, `modelInput`, token budget, `interpretReply`/`receiptResult`, `WORKFLOW_INSTRUCTIONS` |
| [src/minimal/tools.ts](../../agents/openai-sdk/src/minimal/tools.ts) | 373 | `turnTools`: MCP wrapper with private queue, review loop, trace, `DEFAULT_TOOLS` |
| [src/minimal/prompt.ts](../../agents/openai-sdk/src/minimal/prompt.ts) | 44 | `SYSTEM_PROMPT` |
| [src/minimal/reviewer.ts](../../agents/openai-sdk/src/minimal/reviewer.ts) | 205 | Intent reviewer ([reviewer-and-reviewed-execution.md](reviewer-and-reviewed-execution.md)) |
| [src/minimal/README.md](../../agents/openai-sdk/src/minimal/README.md) | 274 | Minimal runtime readme (some prose predates later changes) |
| [src/planned/{chat-runtime,planner,runtime,store}.ts](../../agents/openai-sdk/src/planned/) | 26 / 61 / 261 / 76 | See [planner-runtime.md](planner-runtime.md) |
| [src/planned/README.md](../../agents/openai-sdk/src/planned/README.md) | 93 | Planned runtime readme |
| [src/adapters/stdio-tool-provider.ts](../../agents/openai-sdk/src/adapters/stdio-tool-provider.ts) | 74 | `ToolProvider` over `MCPServerStdio` + static allowlist filter |
| [src/adapters/resolving-mcp-server.ts](../../agents/openai-sdk/src/adapters/resolving-mcp-server.ts) | 189 | `withHostMeta` (trusted identity), `withReferenceGate` (placeholder resolve/mask, schema relax, number coercion) |
| [src/adapters/model-provider.ts](../../agents/openai-sdk/src/adapters/model-provider.ts) | 17 | Points the SDK at OpenAI or an OpenAI-compatible base URL |
| [src/adapters/core-db-store.ts](../../agents/openai-sdk/src/adapters/core-db-store.ts) | 187 | `StateStore` on core's encrypted app DB (the one used in chat) |
| [src/adapters/agent-runs-sql.ts](../../agents/openai-sdk/src/adapters/agent-runs-sql.ts) | 118 | Shared SQL/row mapping for `agent_runs` clarification columns |
| [src/adapters/local-sqlite-store.ts](../../agents/openai-sdk/src/adapters/local-sqlite-store.ts) | 211 | `StateStore` on a plain better-sqlite3 file (tests) |
| [src/adapters/in-memory-store.ts](../../agents/openai-sdk/src/adapters/in-memory-store.ts) | 99 | `StateStore` in memory (tests) |
| [src/ports/state-store.ts](../../agents/openai-sdk/src/ports/state-store.ts) | 103 | `StateStore` port and types (still contains legacy `Plan`/`StepResult`) |
| [src/ports/tool-provider.ts](../../agents/openai-sdk/src/ports/tool-provider.ts) | 20 | `ToolProvider` port |
| [scripts/minimal.test.ts](../../agents/openai-sdk/scripts/minimal.test.ts) | 551 | Builder, tool boundary, queue, runtime, clarification tests |
| [scripts/minimal-review.test.ts](../../agents/openai-sdk/scripts/minimal-review.test.ts) | 462 | Reviewer/publication tests |
| [scripts/planned.test.ts](../../agents/openai-sdk/scripts/planned.test.ts), [planned-db.test.ts](../../agents/openai-sdk/scripts/planned-db.test.ts) | 229 / 39 | Coordinator and DB persistence tests |

## 2. Architecture

```mermaid
flowchart TD
  subgraph core[core process]
    CS[ChatService: ownership, limits, firewall, ChatHost]
    GATE[ReferenceGate: vault resolve + mask]
    EXE[ExecutionService + events]
    RW[reviewed-execution, simulations, tickets]
  end
  CS -->|sanitized text + ChatHost| RT{selected ChatAgentRuntime}
  RT --> MIN[minimal runtime]
  RT --> PLN[planned runtime: planner + coordinator]
  MIN --> B[builder agent: createWalletAgent]
  PLN --> B
  B --> TT[turnTools: private queue + review loop]
  TT --> WR[withReferenceGate / withHostMeta]
  WR -->|stdio MCP| MCP[core MCP child: wallet-tools]
  TT --> REV[fresh intent reviewer]
  TT --> RW
  GATE --- WR
  EXE --- PLN
```

Startup ([shared/chat-runtime.ts](../../agents/openai-sdk/src/shared/chat-runtime.ts)): `createConfiguredRuntime`

1. requires core's `references` gate (throws without it);
2. parses `agents/openai-sdk/.env` with `parseEnv` and calls `loadConfig` with `STORE` forced to `core-db` and `MCP_ALLOWED_TOOLS` defaulting to `DEFAULT_TOOLS`; adds `simulate_transaction` when `propose_transaction` is allowed; de-duplicates; records the full list as `agentTools`; removes `execute_txn` from what the MCP child is asked for (it is a host-only tool);
3. clears `config.mcp.env` — host identity never comes from CLI fallback env in chat;
4. `setTracingDisabled(true)`, `configureModelProvider(config)`;
5. opens `CoreDbStateStore` (not owning the DB) and abandons leftover minimal attempts (`transaction_attempts` in `simulating|reviewing|approved` with `root_run_id IS NULL`);
6. connects `StdioToolProvider`, fails if any allowed MCP tool is missing;
7. builds the builder with `createWalletAgent({model, maxTurns, maxTokensPerTurn, server, references, allowedTools, workflowFor})` where `workflowFor` makes a `createReviewedExecution(host, taskId, {rootRunId})` per invocation;
8. calls the architecture's `createRuntime` factory and logs `chat agent runtime ready`.

Failure after the tool provider connects closes the provider and store and rethrows.

## 3. Public surface & dependencies

### 3a. What core uses

`createChatAgentRuntime(deps)` (both entry modules) returning a `ChatAgentRuntime`: `handle(text, host, {signal,onEvent})`, `cancelWaiting(scope)`, `history(sessionId, limit)`, optional `workflow(scope)` / `subscribeWorkflow(scope, cb)` (planned only), `close()`. `ChatEvent` types (`planning`, `planned`, `step`, `reviewing`, `simulation_ready`, `ticket_ready`, `answering`, `resumed`, `trace`, `previous_question_expired`) are stage notifications only. `ChatHost` carries `userId`, `chatSessionId`, `turnId`, firewall verdict/trace id, SIWE `walletAddress`/`walletChainId`, `allowedChains`, `executionMode` (`wallet`|`autopay`), `autopaySessionRef` (hash, never the secret token) and optional `workflowReply`.

### 3b. What it imports

Directly from core by relative path: `core/src/chat/agent-runtime.js` (types), `core/src/db/index.js` (`query`, `queryOne`, `execute`, `transaction` — the only DB access), `core/src/transactions/{intent-review,reviewed-execution}.js`, `core/src/domain/{execution-intent,execution-ticket}.js`, `core/src/repositories/orchestrator-runs`, `core/src/config/env.js` and `logger` (in `core-db-store.ts`). Tools themselves are called over MCP, not imported.

## 4. Per-file reference

### 4.1 `config.ts` and environment

See section 7 for the table. Notable code facts: blank env values count as unset; `MCP_ALLOWED_TOOLS` empty throws; `OPENAI_API` defaults to `chat_completions` when `OPENAI_BASE_URL` is set else `responses`; `MCP_HOST_*` keys are accepted for CLI use but the chat startup discards them; `withHostSession` only matters for a CLI that no longer exists in this package.

### 4.2 `shared/chat-runtime.ts` — see section 2.

### 4.3 `minimal/runtime.ts` (lifecycle)

- `active` Set enforces one request per chat session in this process ("A request is already running in this chat.").
- `marker(host)`: SHA-256 of `[userId, wallet(lower), chainId, executionMode, autopaySessionRef]` stored as `agent_runs.plan_json.goal` (`minimal-wallet-v1:<hash>`; no synthetic plan steps). A waiting run whose marker differs is cancelled before the agent is called ("agent runtime or connected wallet/chain or request execution mode changed").
- Clarification: `getWaitingRun(session)`; older than `CLARIFY_TTL_MS` → `claimWaitingRun` then `finishRun(... "expired")` and the message is handled as a new request. A reply resumes the same run id with `request = waiting.userMessage` (the original sanitized request), appends `{kind:'planner_question', question, answer}`, and calls the builder with a fresh queue; more than `CLARIFY_MAX_QUESTIONS` pending questions cancels with a "send a new request" message.
- `agent.execute({request, history, clarifications, host, options, taskId: runId})`; abort → cancelled "Check Activity before retrying any transaction"; non-`waiting` results finish the run and append the assistant message.
- `/cancel`: `cancelWaiting` (claims the waiting run, finishes it `cancelled`). History is loaded **before** the current user message is appended so it is not duplicated in the model input.

### 4.4 `minimal/agent.ts` (builder)

`createWalletAgent` returns `{execute(input)}`. Per invocation:

- own `AbortController` (caller cancel propagates; budget breach aborts);
- `budget = min(MODEL_MAX_TOKENS_PER_TURN, input.tokenAllowance)`; usage is tracked on `agent_tool_start/end` and `agent_end` events (so it is only observed between model calls) plus reviewer tokens (`reviewTokens`); over budget → abort, return the latest receipt result or a "Stopped: this request used N tokens" failure;
- `maxTurns = EXECUTOR_MAX_TURNS * (workflowFor ? 4 : 1)` — always ×4 in production (default 24);
- `turnTools(...)` builds the per-invocation tool server (section 4.6); `Agent({name:'Wallet', model, instructions, mcpServers:[server], toolUseBehavior:{stopAtToolNames:['propose_transaction']}})` — the stop name is vestigial because `propose_transaction` is removed from the allowlist in reviewed mode;
- instructions: `SYSTEM_PROMPT`, with two string replacements and `WORKFLOW_INSTRUCTIONS` appended when `input.workflow` exists;
- `modelInput` (section 6), `run(agent, items, {maxTurns, signal, context: host})`;
- outputs go through `interpretReply`: strict JSON `{kind, text, evidence?, workflowOutcome?, pendingTasks?}` (accepts one ```json fence). `receiptResult` derives status text from observed tool receipts (ticket published, dry-run preview, failures, exclusion lists). When a receipt exists, the model's text replaces the receipt text only if the kind is compatible (`answer`/`result`; `proposal` only with a published ticket; `simulation` only without one; failure receipt requires `failure`); otherwise the receipt wins. Without receipts, `result` requires at least one successful tool call; `proposal`/`simulation` claims without receipts become failures; `question` becomes `waiting`;
- any error after tools may have acted returns `receiptResult(observations)` or a generic failure; **it never retries**;
- `finally`: reports tokens used, disposes the tool server (discards the private queue), removes the abort listener.

`WORKFLOW_INSTRUCTIONS` (planned): work only on the active subtask, treat the plan as guidance and the original request as authority, never replay completed work, report `workflowOutcome: "blocked"` when an essential prerequisite failed, keep placeholders exact, treat quotes as estimates and ask for actual amounts instead of substituting, queue is fresh each invocation, prepare-only builds the whole sequence and calls `simulate_transaction` once, up to three `pendingTasks` revisions of unstarted items.

### 4.5 `minimal/prompt.ts`

`SYSTEM_PROMPT` sections: privacy/values (placeholders are complete hidden values, `<ConnectedWallet>`, numeric placeholders as strings, resolve contacts before use, `to_base_units` for exact conversion, calculator is float), transactions (send authorizes wallet handoff, prepare/test only dry run, build every item once, `swap_tokens` rules, tag vocabulary for `parameter_tags`, revocation, call `simulate_transaction({})` only, host publishes approved sends, `rebuild_required`/`cannot_proceed` handling, gas conditions advisory), clarification/interface (only the builder asks questions, a clarification discards the queue), and the response format (one JSON object `{"kind": answer|result|proposal|simulation|question|failure, "text": ...}`).

### 4.6 `minimal/tools.ts` (`turnTools`)

Wraps the real MCP server for one invocation. Key behaviours (details of review/queue in [reviewer-and-reviewed-execution.md](reviewer-and-reviewed-execution.md) section 4):

- advertises only allowlisted tools; rewrites descriptions of the build and prepare tools; `simulate_transaction` schema is `{}`;
- build tools → private queue, model sees queue count only; chain forced to the locked chain; `account` must equal the SIWE wallet; duplicate tool-call ids are cached;
- preparation → trusted account/chain resolution (Autopay-aware), attempt/simulation/review/publication;
- trusted origin recording from `resolve`, `reference_calculator`, `to_base_units`, `read_chain` (account balance, tx value);
- logging/trace: `flowLog("tool.start", {tool, args: JSON.stringify(args)})` (model-written args, unresolved placeholders, 300-char field cap) and `onTrace` events with `safeTrace(args|result)` (secret-key-named fields and 32-byte hex redacted, 4000 chars). Transport exceptions are replaced by `{error:{code:'TOOL_TRANSPORT_FAILED'}}` so URLs/credentials do not enter model context;
- layered wrapper: `scoped = withReferenceGate(withHostMeta(raw), walletReferences(...))`. `walletReferences` replaces the literal `<ConnectedWallet>` with the SIWE address on the way in and masks that address back on output.

### 4.7 `adapters/resolving-mcp-server.ts`

- `withHostMeta`: reads the trusted `ChatHost` from the SDK run context (`toolMetaResolver`), puts a private `__wallet_agent_host` meta key on the call, and on the wire sends only `_meta["wallet-agent/host"] = {userId, chatSessionId, executionMode?, autopaySessionRef?, walletAddress?, walletChainId?, turnId?}`. The model never writes `_meta`.
- `withReferenceGate`: advertises relaxed schemas (drops `pattern`/`format` on strings; numeric types also accept strings); for tool calls (except `SELF_RESOLVING_TOOLS = {reference_calculator, to_base_units, resolve}`) resolves placeholders in arguments through core's `ReferenceGate` scoped to user+chat (error shape `{error:{code,message}}` on failure), coerces numeric strings back to numbers per the tool's own schema, and masks the text output with `gate.maskOutput`.
- Self-resolving tools skip argument resolution (they resolve through the gate themselves inside core) but their output is still masked.

### 4.8 `adapters/stdio-tool-provider.ts`, `model-provider.ts`

`StdioToolProvider`: `MCPServerStdio({name:'wallet-tools', command, args, cwd, cacheToolsList:true, clientSessionTimeoutSeconds:30, env:{DBUS_SESSION_BUS_ADDRESS?, XDG_RUNTIME_DIR?, ...mcp.env}, toolFilter})`; empty allowlist throws; allowlisted-but-missing tools are warned on connect and fail the startup check. `configureModelProvider`: requires `OPENAI_API_KEY`, builds an `OpenAI` client (optionally `baseURL`), `setOpenAIAPI`, disables SDK tracing when a base URL is set, and prints `[model] <model> via <host> (<api>)` to stderr.

### 4.9 State store layer

`StateStore` (sync API) with `CoreDbStateStore` (chat), `LocalSqliteStore` and `InMemoryStore` (tests). Tables on core's app DB (migrations 5, 6, 40): `agent_sessions`, `agent_messages` (sanitized user/assistant text only, never tool output), `agent_runs` (status, `plan_json` marker, `clarifications_json`, wait columns, `workflow_json`), `agent_steps` (planned stages only; minimal writes none). The port still declares `Plan`, `PlanStep`, `StepResult`, `ReplyVerdict` and `saveStepResult` from the removed pipeline; only `savePlan` markers and `appendMessage`, runs, waiting/claim/clarification methods are used by the current runtimes.

## 5. Protocols & data formats

**Builder reply** (text): `{"kind":"answer"|"result"|"proposal"|"simulation"|"question"|"failure","text":"..."}` plus optional `workflowOutcome: "done"|"blocked"`, `pendingTasks[{id,task,dependsOn,completionCriteria}]`, legacy `evidence[]`. Strict zod; one JSON fence tolerated.

**Events** (`ChatEvent`): see 3a. Traces (`kind: 'tool'|'model'|'simulation'|'ticket'`) are emitted only to the advanced-mode trace if enabled by the user; core persists them to `chat_trace_events` (max 4000 chars per field).

**Host observations**: `execute_txn` is produced by `turnTools` after `workflow.execute` succeeds; it is not a model-callable tool.

## 6. Data the LLM provider receives

One provider/model for all agents (`OPENAI_MODEL`, default `gpt-5-mini`; `OPENAI_BASE_URL` may point to another OpenAI-compatible service, which then receives the same data). Tracing upload is disabled in code. The user's API key is sent as the credential only. See also the planner and reviewer tables in [planner-runtime.md](planner-runtime.md) section 6 and [reviewer-and-reviewed-execution.md](reviewer-and-reviewed-execution.md) section 6.

**Builder request** = system instructions + tool schemas + input items.

| Part | Exact content |
|---|---|
| System | `SYSTEM_PROMPT` (+ `WORKFLOW_INSTRUCTIONS` in planned mode) |
| Tools | For each allowlisted tool: name, description (rewritten for build/prepare tools), JSON schema relaxed for placeholders. Default list: `read_chain, lookup_token, get_abi, get_sol_code, fiat_fetch, build_txn, build_smart_txn, swap_tokens, to_base_units, reference_calculator, resolve, extract, simulate_transaction, simulation_result, execution_status, execution_transactions` (`propose_transaction`/`execute_txn` hidden in reviewed mode) |
| Prior conversation | Planned: the active stage's saved SDK history (previous model messages, tool calls and **masked** tool outputs) |
| History | Last `HISTORY_LIMIT` stored chat messages (sanitized user text and earlier assistant text) |
| `HOST CONTEXT` JSON | `connectedWallet`: the literal `<ConnectedWallet>` (or null), `connectedChainId` (real number), `executionMode`, `allowedChains` as `[{chainId, name}]` from the user's policy |
| `ORIGINAL REQUEST` | Sanitized text (placeholders for ENS names, contact/person names, addresses, phones, emails, tx hashes, numbers) + untrusted attachment evidence block when present |
| `CLARIFICATION ANSWERS` | `[{question, answer}]` (answers are firewall-sanitized user text) |
| `WORKFLOW CONTEXT` (planned) | `organizedRequest`, `constraints`, `activeSubtask`, `completed[]` (task, status, summary text, verified step statuses), `remaining[]`, `referenceOrigins`, `prepareOnly` |
| Tool results (every call) | Output of the MCP tool after `maskOutput`: values known to the user's vault for this chat are replaced by their placeholders, **except** number-tag rows and values shorter than 6 characters ([reference-gate.ts:101,20,108](../../core/src/chat/reference-gate.ts)); the SIWE wallet address is masked to `<ConnectedWallet>` |

What therefore reaches the provider for the builder:

- **Placeholders, not values**, for user addresses, contact/person/ENS names, phone/email, hashes and amounts — as long as the firewall detected them and tool outputs pass through the masking gate.
- **Real values** that are public or non-vault: chain id and chain names, `allowedChains`, token symbols, registry/public contract addresses returned by `lookup_token`/`get_abi`/`get_sol_code`, web page text from `extract`, ABI/source text, exchange rates from `fiat_fetch`, on-chain read results (contract view returns, block data, logs) with any address or number not already in the vault, gas figures and review text from `simulate_transaction` (`maximumGasCostWei`, per-item `gasCostWei`/`maxGasCostWei`, `findings`/`warnings`), and the builder's own prior prose.
- Any literal the model itself writes in tool arguments (those arguments are visible to the provider as the model's own output).
- Not sent: calldata, resolved transaction objects, vault contents, session tokens, user id, Autopay session reference or wallet, DB keys. The MCP `simulate_transaction` digest is codes/enums/step indexes only (documented "LLM-SAFE", [simulation-digest.ts:7-12](../../core/src/orchestrator/simulation-digest.ts)); the **agent adapter then adds** `maximumGasCostWei`, per-item `gasCostWei`/`maxGasCostWei`, `outcomes`, `droppedSteps` and the reviewer's `findings`/`warnings` to the result it returns to the builder ([tools.ts:267-271](../../agents/openai-sdk/src/minimal/tools.ts)).

## 7. Configuration, budgets and timeouts

| Knob | Default | Range | Effect |
|---|---|---|---|
| `OPENAI_API_KEY` | none (required) | | Provider credential (startup throws if empty) |
| `OPENAI_MODEL` | `gpt-5-mini` | | Model for planner, builder, reviewer |
| `OPENAI_BASE_URL` | unset | URL | OpenAI-compatible server; also disables SDK tracing |
| `OPENAI_API` | `responses` / `chat_completions` if base URL | enum | |
| `MCP_COMMAND`, `MCP_ARGS`, `MCP_CWD` | `node`, `["--env-file-if-exists=.env","--import","tsx","src/mcp/server.ts"]`, `../../core` | | MCP child launch |
| `MCP_ALLOWED_TOOLS` | config.ts default: 16 names (includes `propose_transaction`, omits `simulate_transaction`; startup adds it). Chat startup falls back to `DEFAULT_TOOLS` (17 names) when the env file has none | non-empty CSV | Static visibility filter on the SDK server |
| `MCP_HOST_*` | unset | | CLI-only identity fallback; ignored/cleared by chat startup |
| `STORE` | `core-db` (forced in chat) | memory/sqlite/core-db | |
| `HISTORY_LIMIT` | 10 | 0-100 | History messages given to builder/planner |
| `EXECUTOR_MAX_TURNS` | 6 | 1-50 | Builder SDK turns; effective ×4 = 24 in reviewed mode |
| `MODEL_MAX_TOKENS_PER_TURN` | 100 000 | >= 1000 | Per-invocation token ceiling (builder+reviewer; planner in planned) |
| `PLANNER_MAX_STEPS` | 6 | 1-20 | Planned only |
| `CLARIFY_TTL_MS` | 180 000 | >= 10 000 | Pending question expiry |
| `CLARIFY_MAX_QUESTIONS` | 2 | 1-5 | Questions per run |
| Reviewer `maxTurns` | 6 | constant | |
| MCP session timeout | 30 s | constant ([stdio-tool-provider.ts:44](../../agents/openai-sdk/src/adapters/stdio-tool-provider.ts)) | Cold start of the child |
| Core `CHAT_RUN_TIMEOUT_MS` | 300 000 | core env | Aborts a whole chat turn |
| Core `CHAT_MAX_TEXT_CHARS` | 8 000 | <= 60 000 | Size of text entering the agent |
| Core `CHAT_MAX_RUNS_PER_USER` | 2 | <= 20 | Concurrent runs |
| `EXECUTION_TICKET_TTL_MS` | 900 000 | core env | Review/publication window |

No `max_tokens`/temperature is set on provider requests; the token ceiling is enforced only by aborting between model calls.

## 8. Interactions with other modules

1. **Core chat → agent**: sanitized text and `ChatHost`; the agent returns `{status, runId, text}`; core rehydrates placeholders for the owner before display ([http-chat.md](http-chat.md)).
2. **Agent → MCP**: every tool call passes `withReferenceGate` → `withHostMeta` → stdio; identity travels only in `_meta` ([mcp.md](mcp.md)).
3. **Agent → core DB**: `CoreDbStateStore` and `workflow` code use core's `query/execute/transaction`.
4. **Agent → reviewed execution**: `createReviewedExecution` records attempts/origins and publishes tickets ([reviewer-and-reviewed-execution.md](reviewer-and-reviewed-execution.md)).
5. **Planned → execution service/events**: `getTicket`, `reject`, `events.subscribe` ([execution.md](execution.md)).
6. **Wallet signing** is never an agent action; Autopay selection is validated by core before the agent sees a request ([execution.md](execution.md)).

## 9. Error model

Agent-level failures are returned as `ChatTurn {status: 'failed'|'cancelled'|'waiting'|'completed', text}`; text is user-safe (no stack, URL, key). Tool errors reach the model as `{error:{code,message,...}}` JSON from MCP or from the gate (`REFERENCE_NOT_FOUND`, `CONTACT_NEEDS_RESOLUTION`, `NAME_NEEDS_INPUT`, `UNCLASSIFIED_VALUE`, ...). Transport exceptions become `TOOL_TRANSPORT_FAILED`. Review/publication errors are `ReviewWorkflowError` codes (`REVIEW_EXPIRED`, `CORRECTIONS_EXHAUSTED`, `SIMULATION_MISMATCH`, `ATTEMPT_NOT_CURRENT`, `WORKFLOW_*`, ...). Budget breach, abort and unknown errors return receipt-based text or fixed fallback sentences. A model that returns invalid JSON yields "The model returned an invalid response" unless a receipt exists.

## 10. Tests

| Command (from `agents/openai-sdk/`) | Covers |
|---|---|
| `npm run typecheck` | `tsc --noEmit` |
| `npm run test:minimal` | `scripts/minimal.test.ts`: flow-log redaction, builder reply interpretation, receipts, tool boundary with real core registry, queue (including > 10 items), clarification persistence, wallet/chain change cancellation, concurrency, abort |
| `node --import tsx scripts/minimal-review.test.ts` | Reviewer, correction loop, publication, comparisons |
| `npm run test:planned` | `planned.test.ts` + `planned-db.test.ts`: coordinator, clarification, revisions, reconciliation, persistence |

Per handover section 9 the last recorded counts were 56 agent tests (24 minimal, 17 reviewer, 11 planned lifecycle, 1 planned persistence plus others); counts here are not re-run. Offline fakes do not establish live model behavior.

## 11. Known issues / limitations / pending work

1. **Reviewer console dump** — [reviewer.ts:200](../../agents/openai-sdk/src/minimal/reviewer.ts) (`console.log` of the SDK run result). See [reviewer-and-reviewed-execution.md](reviewer-and-reviewed-execution.md). The builder's full result dump was removed (handover P1 audit still open).
2. **Unmasked numbers and short values in tool output.** `maskOutput` skips `number` rows and values shorter than 6 characters ([reference-gate.ts:101,108](../../core/src/chat/reference-gate.ts)): short ENS names/contact names echoed by a tool, and numeric values (balances not saved as references, gas figures, rates, amounts inside ABI/web text) can reach the provider. Masking is exact-string, not semantic.
3. **Tool arguments are model-authored and logged.** `flowLog("tool.start", ... args)` ([tools.ts:294](../../agents/openai-sdk/src/minimal/tools.ts)) writes up to 300 chars of model-written arguments per call to stderr; `onTrace` stores up to 4000 chars of args/results in `chat_trace_events` when advanced mode is on ([tools.ts:295,349](../../agents/openai-sdk/src/minimal/tools.ts)). Placeholders normally, but a model that types a literal logs it.
4. **Untrusted content in the builder context.** `extract`/`get_sol_code`/`get_abi` output and attachment evidence are plain text in the prompt; the prompt tells the model to treat them as data ([prompt.ts:4](../../agents/openai-sdk/src/minimal/prompt.ts)) but nothing structural enforces it. `extract` ignores the firewall verdict and returns raw page text ([mcp.md](mcp.md) section 9). The builder's authority is bounded by host-side checks: queue-only builders, reviewer, policy, wallet signing.
5. **Builder prose is user-visible and authoritative-looking.** `interpretReply` shows the model's text when kind-compatible with receipts ([agent.ts:150-161](../../agents/openai-sdk/src/minimal/agent.ts)); receipts control status but not wording, so text can misdescribe amounts/recipients (receipts are authoritative; Activity shows real transactions). In planned mode this text is saved as `Builder report` and fed to later stages.
6. **Token budget is advisory.** Usage is observed only between model calls ([agent.ts:206-213, 233-236](../../agents/openai-sdk/src/minimal/agent.ts)); there is no provider-side `max_tokens`; effective turns are ×4 ([agent.ts:201](../../agents/openai-sdk/src/minimal/agent.ts)); planned background resumes get a fresh budget ([planner-runtime.md](planner-runtime.md) section 8).
7. **Stale `StateStore` surface.** `ports/state-store.ts` retains planner/executor-era types and `saveStepResult`; unused methods and an `agent_steps` write path remain in `core-db-store.ts`.
8. **Vestigial `toolUseBehavior: stopAtToolNames: ['propose_transaction']`** ([agent.ts:231](../../agents/openai-sdk/src/minimal/agent.ts)) and `propose_transaction` entries in `DEFAULT_TOOLS`/`PREPARE_TOOLS` remain for legacy/CLI use; they are removed from the builder in reviewed mode ([tools.ts:96-99](../../agents/openai-sdk/src/minimal/tools.ts)). Calling `propose_transaction` after a dry run re-simulates and must not be re-enabled in the reviewed path.
9. **Allowlist handling.** `MCP_ALLOWED_TOOLS` in `.env` overrides the default; a stale narrow list silently removes builders. `config.ts` comments say transaction tools stay disabled without `MCP_HOST_USER_ID`, but chat provides identity per call from `_meta` ([config.ts:43-46](../../agents/openai-sdk/src/config.ts)).
10. **Minimal and planned diverge on authority.** Minimal has no planner `prepareOnly` downgrade and no parent-request budget ([workflow-limits.ts](../../core/src/transactions/workflow-limits.ts) needs `rootRunId`).
11. **Idempotency.** Per-chat locks and invocation locks exist; repeated `chat.send` after unknown delivery is not deduplicated (handover P2).
12. **Documentation drift.** [agents/README.md](../../agents/README.md) and parts of [minimal/README.md](../../agents/openai-sdk/src/minimal/README.md) still say "planner-executor", "15 tools" and `PLANNER_MAX_STEPS is unused`; the empty `agents/planner_executor/` directory is unreferenced.
13. **Live regression matrix incomplete** (handover P1): no automated end-to-end run against a real model for either runtime.
