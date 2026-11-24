# Agent runtimes (`agents/`)

## 1. Purpose & scope

`agents/` holds the reasoning runtimes that turn a (firewall-sanitized) chat message into an answer. Only one runtime is implemented: `agents/openai-sdk`, a **planner → executor → answerer** loop on the OpenAI Agents SDK (`@openai/agents`). Core's HTTP server loads it in-process through a dynamic `import()` (`CHAT_AGENT_MODULE`) and talks to it only through the `ChatAgentRuntime` port in `core/src/chat/agent-runtime.ts`. The runtime gets its tools from core's MCP server (`core/src/mcp/server.ts`), which it spawns as a stdio child process. It keeps conversation memory and run state behind a `StateStore` port; by default that is core's encrypted app DB (`agent_*` tables). It can also run standalone as a terminal CLI.

**Naming:** `agents/openai-sdk/src/orchestrator.ts` (class `Orchestrator`) is the *agent's* turn loop (plan, execute steps, answer, pause/resume). It is **not** `core/src/orchestrator/`, which is core's transaction pipeline (intent → policy → simulation → execution ticket). The agent reaches that pipeline only indirectly, through MCP tools such as `propose_transaction` and `simulate_transaction`.

`agents/langgraph/` and `agents/conformance/` are **placeholders**: each holds only a 3-line README and no code.

| File | Lines | Role |
|---|---|---|
| [agents/README.md](../../agents/README.md) | 8 | Index of runtimes (openai-sdk, langgraph, conformance) |
| [agents/conformance/README.md](../../agents/conformance/README.md) | 3 | Placeholder: "shared scenarios run against every runtime". No code |
| [agents/langgraph/README.md](../../agents/langgraph/README.md) | 3 | Placeholder: "Python runtime built on LangGraph". No code |
| [openai-sdk/README.md](../../agents/openai-sdk/README.md) | 112 | Package README: layout, setup, tool permissions, storage, clarification |
| [openai-sdk/package.json](../../agents/openai-sdk/package.json) | 32 | ESM package `@wallet-agent/openai-sdk`, npm scripts, pinned deps |
| [openai-sdk/tsconfig.json](../../agents/openai-sdk/tsconfig.json) | 17 | Strict NodeNext TS config, `noEmit` (run via `tsx`) |
| [openai-sdk/.env.example](../../agents/openai-sdk/.env.example) | 40 | Template for `agents/openai-sdk/.env` |
| [openai-sdk/.gitignore](../../agents/openai-sdk/.gitignore) | 3 | Ignores `node_modules/`, `data/`, `.env` |
| [src/chat-runtime.ts](../../agents/openai-sdk/src/chat-runtime.ts) | 108 | `createChatAgentRuntime`: the adapter core loads (implements `ChatAgentRuntime`) |
| [src/index.ts](../../agents/openai-sdk/src/index.ts) | 89 | Composition root: `createApp`, `createStore`; CLI entry point |
| [src/cli.ts](../../agents/openai-sdk/src/cli.ts) | 99 | readline terminal loop, event printers |
| [src/config.ts](../../agents/openai-sdk/src/config.ts) | 135 | The only reader of env; zod `EnvSchema` → `AppConfig` |
| [src/orchestrator.ts](../../agents/openai-sdk/src/orchestrator.ts) | 408 | Agent turn state machine (plan/steps/answer, waiting/resume/reask/cancel/expire) |
| [src/agent/planner.ts](../../agents/openai-sdk/src/agent/planner.ts) | 199 | Planner agent (no tools): `PlanSchema`, prompt, retries, `validatePlan` |
| [src/agent/executor.ts](../../agents/openai-sdk/src/agent/executor.ts) | 202 | Executor agent (MCP tools): runs one step, text-JSON reply parsing, retry rule |
| [src/agent/answerer.ts](../../agents/openai-sdk/src/agent/answerer.ts) | 37 | Answerer agent (no tools): writes the final answer from the step results |
| [src/agent/Untitled-1](../../agents/openai-sdk/src/agent/Untitled-1) | 89 | Stray personal brainstorming notes (not code; see §9) |
| [src/adapters/stdio-tool-provider.ts](../../agents/openai-sdk/src/adapters/stdio-tool-provider.ts) | 66 | `ToolProvider` over `MCPServerStdio` plus a static allowlist filter |
| [src/adapters/resolving-mcp-server.ts](../../agents/openai-sdk/src/adapters/resolving-mcp-server.ts) | 184 | MCP wrappers: `withHostMeta` (per-call identity), `withReferenceGate` (placeholder resolve/mask) |
| [src/adapters/model-provider.ts](../../agents/openai-sdk/src/adapters/model-provider.ts) | 17 | Points the SDK at OpenAI or an OpenAI-compatible base URL |
| [src/adapters/core-db-store.ts](../../agents/openai-sdk/src/adapters/core-db-store.ts) | 187 | `StateStore` on core's encrypted app DB via core's DB helpers |
| [src/adapters/local-sqlite-store.ts](../../agents/openai-sdk/src/adapters/local-sqlite-store.ts) | 211 | `StateStore` on a plain better-sqlite3 file (own schema and upgrade) |
| [src/adapters/in-memory-store.ts](../../agents/openai-sdk/src/adapters/in-memory-store.ts) | 99 | `StateStore` in memory (tests) |
| [src/adapters/agent-runs-sql.ts](../../agents/openai-sdk/src/adapters/agent-runs-sql.ts) | 118 | Shared SQL and row mapping for the `agent_runs` clarification columns |
| [src/ports/state-store.ts](../../agents/openai-sdk/src/ports/state-store.ts) | 102 | `StateStore` port and domain types (Plan, StepResult, WaitingRun, …) |
| [src/ports/tool-provider.ts](../../agents/openai-sdk/src/ports/tool-provider.ts) | 20 | `ToolProvider` port |
| [scripts/offline-checks.ts](../../agents/openai-sdk/scripts/offline-checks.ts) | 490 | Assertion suite without an LLM (real MCP child, all stores, gate wrapper) |
| [scripts/step1-hello.ts](../../agents/openai-sdk/scripts/step1-hello.ts) | 12 | One plain Agent call (smoke test for the model config) |
| [scripts/step2-executor.ts](../../agents/openai-sdk/scripts/step2-executor.ts) | 30 | Executor alone with real MCP tools |
| [scripts/step3-planner.ts](../../agents/openai-sdk/scripts/step3-planner.ts) | 32 | Planner alone on 6 prompt shapes |
| [scripts/step4-orchestrator.ts](../../agents/openai-sdk/scripts/step4-orchestrator.ts) | 23 | Full flow with the in-memory store |
| [scripts/step5-sqlite.ts](../../agents/openai-sdk/scripts/step5-sqlite.ts) | 25 | Full flow on SQLite plus a history-dependent follow-up |
| [scripts/test-mcp-tools-direct.ts](../../agents/openai-sdk/scripts/test-mcp-tools-direct.ts) | 83 | Direct MCP calls to the 5 transaction tools on Sepolia (no LLM) |

`package-lock.json` is not covered. A local `agents/openai-sdk/.env` exists but is gitignored and not documented here.

## 2. Architecture

```
core HTTP server process (core/src/http/server.ts)
 ┌──────────────────────────────────────────────────────────────────────────────────────┐
 │ ChatService.send ──firewall──► runtime.handle(sanitizedText, ChatHost, {signal,onEvent})
 │ ChatService.cancel ─────────► runtime.cancelWaiting(scope)                            │
 │ ChatService.history ────────► runtime.history(chatSessionId, limit)                   │
 │                     │                                                                 │
 │   agents/openai-sdk/src/chat-runtime.ts  (createChatAgentRuntime)                     │
 │     eventMapper: OrchestratorEvent ─► ChatEvent (stages only)                         │
 │                     │                                                                 │
 │   Orchestrator.handle(sessionId, text, {signal, onEvent, host: TurnHost})             │
 │     ├─ StateStore (CoreDbStateStore, ownsDatabase:false) ── core/src/db helpers ──┐   │
 │     │     agent_sessions / agent_messages / agent_runs / agent_steps              │   │
 │     ├─ Planner  (Agent "Planner", outputType PlanSchema; fallback "PlannerText")  │   │
 │     │     input = last N messages + request [+ clarifications + pending Q/reply]  │   │
 │     ├─ Executor (Agent "Executor", mcpServers=[gate(hostMeta(stdio))]) per step   │   │
 │     │     │ SDK tool call ─► withReferenceGate.callTool                           │   │
 │     │     │     resolveArgs(args, scope) ─► core ReferenceGate (vault)            │   │
 │     │     │     coerceNumbers ─► withHostMeta.callTool (_meta wallet-agent/host)  │   │
 │     │     │     maskOutput(text, scope) ◄── tool result                           │   │
 │     └─ Answerer (Agent "Answerer", no tools)                                      │   │
 │                                                                                   ▼   │
 │                                                   core/data/app.db (SQLCipher, shared │
 │                                                   connection owned by the server)     │
 └───────────────────────────│──────────────────────────────────────────────────────────┘
                             │ stdio (MCP JSON-RPC), spawned by MCPServerStdio
                             ▼
   child: node --env-file-if-exists=.env --import tsx src/mcp/server.ts   (cwd core/)
     tools offered: read_chain, get_abi, get_sol_code, fiat_fetch, build_txn, build_smart_txn,
       resolve, reference_calculator, extract, propose_transaction, simulate_transaction,
       simulation_result, execution_status, execution_transactions
     the agent sees only MCP_ALLOWED_TOOLS (SDK static tool filter)
     identity per call from _meta["wallet-agent/host"] (core/src/mcp/host_context.ts)
       or from MCP_HOST_* env (CLI fallback)
```

The CLI (`npm start`) uses the same `createApp` with no reference gate and no host. The store comes from `STORE`, and the child gets `MCP_HOST_*` from the environment.

## 3. Public surface & dependencies

### (a) What core uses
- `createChatAgentRuntime: CreateChatAgentRuntime` exported from `src/chat-runtime.ts`. Core's `loadChatRuntime` (`core/src/http/server.ts`) imports `config.chat.agentModule`, which is `path.resolve(core/, CHAT_AGENT_MODULE)` with default `../agents/openai-sdk/src/chat-runtime.ts`. It throws `CHAT_AGENT_MODULE … does not export a createChatAgentRuntime function` if the export is missing, then calls it with `{ logger: logger.child({module:'agent'}), references }`.
- The returned `ChatAgentRuntime` object: `handle`, `cancelWaiting`, `history`, `close`.
- Nothing else is imported by core. Core's build never statically imports agent code.

### (b) What it imports
From **core** (relative paths into `../../../core/src/…`):
| Import | By | Use |
|---|---|---|
| `chat/agent-runtime.ts` types (`ChatAgentRuntime`, `ChatEvent`, `ChatTurn`, `CreateChatAgentRuntime`, `ReferenceGate`, `ChatScope`) | chat-runtime, index, resolving-mcp-server | port contract |
| `db/index.ts` (`initDatabase`, `closeDatabase`, `query`, `queryOne`, `execute`, `transaction`) | core-db-store (only file importing core runtime code) | app DB access |
| `config/env.ts` `loadConfig` | core-db-store | build core config from `core/.env` |
| `logger/logger.ts` `createLogger` | core-db-store | logger for `initDatabase` |
| `connectors/sqlcipher/index.ts` `KeyProvider` (type) | core-db-store | test override key |

External libraries (exact pins in package.json; Node ≥ 22.9):
| Package | Version | Use |
|---|---|---|
| `@openai/agents` | 0.22.0 | `Agent`, `run`, `user`, `assistant`, `MCPServerStdio`, `createMCPToolStaticFilter`, `setDefaultOpenAIClient`, `setOpenAIAPI`, `setTracingDisabled`, `MCPServer`/`MCPToolMetaContext` types |
| `openai` | 7.57.0 | `OpenAI` client given to the SDK |
| `zod` | 4.6.7 | env schema, `PlanSchema`, `ExecutorOutput` |
| `better-sqlite3` | 13.2.0 | `LocalSqliteStore`, test readback |
| `@modelcontextprotocol/sdk` | 1.32.2 | declared dependency; not imported directly by src (used through `@openai/agents`) |
| dev: `tsx` 4.23.15, `typescript` 7.0.2, `@types/node` 26.6.6, `@types/better-sqlite3` 9.6.0 | | |

npm scripts: `typecheck` (`tsc --noEmit`), `start` (CLI), `test:step1`…`test:step5`, `test:offline`. All run as `node --env-file-if-exists=.env --import tsx <file>`. `test-mcp-tools-direct.ts` has no npm script.

## 4. Per-file reference

### 4.1 `src/chat-runtime.ts`
This adapter packages the runtime for core's HTTP server. It runs in the server's process. Its config comes from `agents/openai-sdk/.env`, read with `parseEnv` and **never written to `process.env`**. `STORE` is forced to `core-db`, tracing is disabled, and the DB connection belongs to the server.

- `PACKAGE_ROOT` = `agents/openai-sdk/` (from `import.meta.url`).
- `eventMapper(onEvent: (e: ChatEvent)=>void): (e: OrchestratorEvent)=>void`. This is per turn. It keeps `total` (set from the `plan` event) and `indexOf: Map<stepId,index>` (set from `step_start`). Mapping:
  | OrchestratorEvent | ChatEvent |
  |---|---|
  | `planning` | `{type:'planning'}` |
  | `plan` | `{type:'planned', steps: plan.steps.length}` |
  | `step_start` | `{type:'step', index, total: e.total, state:'started'}` |
  | `step_end` | `{type:'step', index: indexOf.get(id) ?? 0, total, state: success ? 'succeeded' : 'failed'}` |
  | `answering` | `{type:'answering'}` |
  | `resumed` | `{type:'resumed'}` |
  | `expired` | `{type:'previous_question_expired'}` |
  | `waiting`, `reask`, `cancelled` | dropped (the turn result carries them) |
  No text, plan contents or tool output crosses this boundary.
- `toChatTurn(r: TurnResult): ChatTurn` → `{ status: r.status, runId: r.runId, text: r.answer }`.
- `createChatAgentRuntime({ logger, references })`:
  1. Reads `PACKAGE_ROOT/.env` if it exists, then runs `loadConfig({...env, STORE:'core-db'})`. This throws on invalid env or an empty allowlist.
  2. `setTracingDisabled(true)`.
  3. `new CoreDbStateStore({ coreRoot, ownsDatabase:false })`. This throws if core's agent migrations are missing.
  4. `createApp(config, { store, references? })`. This configures the model provider (throws if `OPENAI_API_KEY` is empty), **spawns the MCP child** and lists tools.
  5. `logger.info({model, tools, references}, 'chat agent runtime ready')`.
  - `handle(text, host, {signal, onEvent})` calls `orchestrator.handle(host.chatSessionId, text, {signal, onEvent: eventMapper(onEvent), host:{userId, chatSessionId, turnId, firewall, walletAddress?}})` and returns a `ChatTurn`. The orchestrator session id **is** core's chat session id.
  - `cancelWaiting({userId, chatSessionId})`: returns `null` if `store.getWaitingRun(chatSessionId)` is null. Otherwise it calls `orchestrator.handle(chatSessionId, CANCEL_COMMAND, {host:{userId, chatSessionId}})`, with no signal or event sink.
  - `history(chatSessionId, limit)` → `store.loadRecentMessages` mapped to `{role, content, createdAt}`. It does no owner check (core's `ChatService.history` calls `assertOwner` first).
  - `close()` → `app.close()`, which closes the MCP child. The store's `close()` is a no-op because it does not own the DB.

### 4.2 `src/index.ts` (composition root)
- `createStore(config): StateStore` switches on `config.store.kind`: `memory` → `InMemoryStateStore`, `sqlite` → `LocalSqliteStore(sqlitePath)`, `core-db` → `CoreDbStateStore({coreRoot})` (owns the DB).
- `executorServers(tools, references?)` (internal) wraps each `tools.servers()` entry as `withHostMeta(s)`, then `withReferenceGate(…, references)` when a gate is given.
- `interface App { orchestrator; store; tools; close(): Promise<void> }`.
- `createApp(config, hooks = {}) : Promise<App>` with hooks `{ onEvent?, tools?: ToolEvents, store?, references?: ReferenceGate }`:
  - `configureModelProvider(config)`, which may throw on a missing key.
  - The store is `hooks.store ?? createStore(config)`.
  - `new StdioToolProvider(config.mcp)`, then `await tools.connect()`, which **spawns the child process**.
  - The Planner is built with `tools: await tools.listTools()`. The capability summary is fixed at startup.
  - The Executor is built with `mcpServers: executorServers(...)`, `maxTurns: config.executor.maxTurns` and `events` when given.
  - The Answerer is built with `{model}`.
  - The `Orchestrator` gets `historyLimit`, `clarify` and the optional `onEvent`.
  - `close()` runs `await tools.close()`, then `store.close()`.
  - There is no try/catch: if `connect()` throws, the store opened above is not closed.
- CLI entry: when `process.argv[1]` equals this file's path, it dynamically imports `cli.js` and runs `runCli(loadConfig(), argv.slice(2), createApp)`.

### 4.3 `src/cli.ts`
- `clip(s, n=160)` truncates with `…` and collapses whitespace.
- `printEvent(e: OrchestratorEvent)` writes one stderr line per event type (`[planner]`, `[executor]`, `[answer]`, `[waiting]`, `[resumed]`, `[expired]`, `[cancelled]`). For `plan` it prints the goal and each step with its dependencies, or "direct answer (no tools)".
- `printToolEvents: ToolEvents` prints `[tool] → name args` and `[tool] ← name result` (clipped).
- `parseSession(argv)` takes the value after `--session`/`-s`, else `s-<8 hex of randomUUID>`.
- `runCli(config, argv, createApp)`:
  - Calls `createApp(withHostSession(config, sessionId), {onEvent: printEvent, tools: printToolEvents})`.
  - Prints the session info and how many earlier messages were loaded.
  - The SIGINT handler runs shutdown, then `process.exit(130)`.
  - The loop reads lines through the readline async iterator, so lines typed while busy are buffered. It skips blank lines and stops on `exit`/`quit` or EOF.
  - Each line goes to `orchestrator.handle(sessionId, line)` with **no host, signal or reference gate**. The answer goes to stdout as `agent> …`; errors go to stderr as `[error] …`.
  - `shutdown` is idempotent: it closes readline, then `app.close()`.

### 4.4 `src/config.ts`
- `PACKAGE_ROOT` = `agents/openai-sdk/`. Relative paths resolve against it, not against cwd.
- `csv`: a string (default `""`) split on commas, trimmed, empties dropped.
- `jsonStringArray`: a string (default `"[]"`) parsed as JSON. A custom zod issue is raised unless the result is an array of strings.
- `EnvSchema` (zod object). All env vars are listed in §5.4.
- `interface AppConfig { openai:{apiKey, model, baseURL|null, api}; mcp:{command,args,cwd,allowedTools,env}; store:{kind,sqlitePath,coreRoot,historyLimit}; executor:{maxTurns}; planner:{maxSteps}; clarify:{ttlMs,maxQuestions} }`.
- `loadConfig(env = process.env): AppConfig`:
  - Drops undefined and blank values, so `FOO=` means "unset" and the default applies.
  - `EnvSchema.parse` throws `ZodError` on invalid values.
  - Throws `MCP_ALLOWED_TOOLS is empty; refusing to start with no tool allowlist` when the allowlist is empty.
  - `api` = `OPENAI_API ?? (OPENAI_BASE_URL ? 'chat_completions' : 'responses')`.
  - `mcp.cwd`, `sqlitePath` and `coreRoot` are resolved against `PACKAGE_ROOT`.
  - `mcp.env` = `hostEnv(e)`.
- `HOST_KEYS` = the six `MCP_HOST_*` names. `hostEnv(e)` copies those that are set.
- `withHostSession(config, sessionId)`: if `MCP_HOST_USER_ID` is set and `MCP_HOST_SESSION_ID` is not, it returns a copy with `MCP_HOST_SESSION_ID = sessionId`. Otherwise it returns the same config.
- `requireApiKey(config)` throws `OPENAI_API_KEY is not set (copy .env.example to .env and fill it in)`.

### 4.5 `src/orchestrator.ts` (agent turn loop)
Types:
- `AgentCallOptions { signal?: AbortSignal; host?: TurnHost }`.
- `CANCEL_COMMAND = "/cancel"`. Matching is case-insensitive on the trimmed text.
- `MAX_REASKS = 3` (internal).
- `OrchestratorEvent`: `planning` | `plan{plan}` | `step_start{step,index,total}` | `step_end{step,result,ms}` | `answering` | `waiting{kind,question,questionsAsked}` | `resumed{kind,stepId}` | `reask{verdict,count}` | `expired{runId,waitedMs}` | `cancelled{runId,reason}`.
- `TurnResult { runId: string|null; status: 'completed'|'failed'|'waiting'|'cancelled'; answer: string; plan: Plan|null }`. `runId` is null only for `/cancel` with nothing to cancel.
- `TurnHost { userId; chatSessionId; turnId?; firewall?: {verdict:'ALLOW'|'SUSPICIOUS'; traceId}; walletAddress? }`. This is the trusted identity, and it becomes the SDK run context.
- `TurnOptions { onEvent?; signal?; host? }`. `Turn` (internal) has `{emit, signal, host}`.
- `ClarifyOptions { ttlMs; maxQuestions }`.
- `RunCtx` (internal) has `{turn, runId, sessionId, request (original), plan, results: Map, clarifications, questionsAsked}`.
- `Resume` (internal) has `{pending:{question, reply}, wait: WaitingRun}`.

`class Orchestrator(deps: {store, planner, executor, answerer, historyLimit, clarify, onEvent?, now?})`:
- `makeTurn(opts)`: the event sink is `opts.onEvent ?? deps.onEvent`.
- `now()`: `deps.now?.() ?? Date.now()`. This injectable clock is used only for the expiry check.
- `handle(sessionId, message, opts={})` is the single entry point:
  1. `store.ensureSession(sessionId)`.
  2. `waiting = store.getWaitingRun(sessionId)`. If `now − waitingSince > ttlMs` and `claimWaitingRun` succeeds, it calls `finishRun(runId,'expired',null,"no reply within Ns")`, emits `expired`, and sets `waiting = null`. No chat message is written for the expiry.
  3. If the text is `/cancel` (lowercased), it returns `cancelCommand`.
  4. Otherwise it calls `resume(waiting, text)` if a run is waiting, else `start(sessionId, text)`.
- `start`:
  - Loads history (last `historyLimit` messages) **before** appending the user message.
  - Calls `appendMessage(user)`, then `createRun(sessionId, request, {firewallVerdict, firewallTraceId}?)`.
  - Continues with `planPhase(ctx, history, null)`.
- `resume(wait, reply)`:
  - If `claimWaitingRun` fails, it returns `{status:'waiting', answer:"That question is already being answered.", plan}`. This guards against a double submit.
  - Otherwise it loads history, appends the reply with the run id, emits `resumed`, and rebuilds `RunCtx` from `WaitingRun`. `results` comes from `completedSteps` and `request` from `userMessage`.
  - `planner_question` → `planPhase(…, resume)`.
  - `executor_question` → finds the index of `wait.stepId` in the plan. If the step is missing it calls `finish('failed', "Sorry, I lost track…", "resume: step X not in plan")`. Otherwise it continues with `stepsPhase(ctx, index, resume)`.
- `cancelCommand`:
  - With no waiting run, or a failed claim: it appends the user `/cancel` and the assistant reply "There is nothing to cancel." and returns `{runId:null, status:'completed'}`. No run row is created.
  - Otherwise it appends the user text, emits `cancelled{reason:'user'}`, calls `finishRun('cancelled', "OK, I've cancelled that request…", 'cancelled by user')`, appends the assistant message, and returns `status:'cancelled'`.
- `planPhase(ctx, history, resume)`:
  - Returns `aborted` if the signal is already aborted. Then it emits `planning`.
  - Calls `planner.plan({request, history, clarifications, pending, signal?, host?})`. If that throws, it returns `aborted` when aborted; otherwise `finish('failed', "Sorry, I couldn't work out how to answer that…", "planner: <msg>")`. The provider error text goes only to `agent_runs.error`.
  - When resuming: a verdict of `unclear`/`unrelated` → `reask`. Otherwise it calls `recordAnswer('planner_question')`.
  - Then `savePlan` and emit `plan`.
  - Exactly one outcome follows: `clarifying_question` → `askUser('planner_question')`; `direct_answer` → `finish('completed', direct_answer)`; otherwise `stepsPhase(ctx, 0, null)`.
- `stepsPhase(ctx, from, resume)` loops over steps `i = from…`:
  - Checks abort, then emits `step_start`.
  - `context` = for each `depends_on` id, `"[id] task\n→ output"` joined by blank lines, or `null`. A step sees only its dependencies.
  - Calls `executor.execute({task, context, clarifications, pending: (resuming this step) ? resume.pending : null})`.
  - If aborted after the call, it saves `{status:'failed', error:'aborted'}` for the step and returns `aborted`.
  - If resuming this step: a verdict of `unclear`/`unrelated` → `reask`. Otherwise `recordAnswer('executor_question', step.id)`.
  - `needs_input` → `askUser('executor_question', step.id, question)`. The step stays `pending` in the DB and re-runs on resume.
  - Otherwise it calls `saveStepResult` (timestamps in ms), stores the result in `ctx.results` and emits `step_end`.
  - It stops on the first non-success with `finish('failed', "I couldn't complete step X (\"task\"): error", "step X: error")`.
  - After the loop: abort check, emit `answering`, then build `summary` = all steps as `"[id] task\n→ output"`.
  - `answerer.answer(request, summary, clarifications, callOpts)` → `finish('completed', answer || summary)`. If the answerer throws, it returns `aborted` when aborted; otherwise `finish('completed', summary, "answerer: <msg>")`. The raw results become the answer.
- `callOpts(ctx)` returns `{signal?, host?}` with only the keys that are set.
- `aborted(ctx)`: emits `cancelled{reason:'aborted'}`, then `finish('cancelled', "Stopped.", "aborted")`.
- `askUser(ctx, kind, stepId, question)`:
  - `questionsAsked+1 > maxQuestions` → emit `cancelled{reason:'too many questions'}` and `finish('cancelled', "I'd need more details than I can ask for…", "question cap (N) reached")`.
  - Otherwise: `setWaiting(runId, {kind, stepId, question, questionsAsked, reaskCount:0, clarifications})`, append the assistant question, emit `waiting`, and return `status:'waiting', answer: question`.
- `reask(ctx, wait, verdict)`:
  - `count = reaskCount+1`; emits `reask`.
  - `count >= 3` → emit `cancelled{reason:'no usable answer'}` and `finish('cancelled', "I couldn't get the information I needed…", "re-ask cap (3) reached")`.
  - Otherwise the text is written in code. On count 1 it is `"<lead> <original question>"`, where the lead is "That doesn't look like an answer to my question." for `unrelated` and "That didn't answer my question." otherwise. On count 2 it is `"I still don't have what I need to continue. Please answer: <q>\nOr type /cancel to stop and start something new."`.
  - Then `setWaiting` with the same question and `questionsAsked`, the new `reaskCount`, and the current clarifications. It appends the assistant text and returns `waiting`.
- `recordAnswer(ctx, kind, stepId, pending)`: appends `{kind, stepId, question, answer: reply}` to `ctx.clarifications` and calls `saveClarifications`.
- `finish(ctx, status, answer, error)`: `finishRun`, then append the assistant `answer`, then return a `TurnResult`.
- `errMsg(e)`: the message or `String(e)`.

Invariants:
- All writes are synchronous and happen after the awaited LLM/MCP call.
- A turn's events go only to its own sink.
- Re-ask text always quotes the stored original question.
- The model only judges (`reply_verdict`); code decides.

### 4.6 `src/agent/planner.ts`
- `PlanSchema` (zod): `goal: string`; `direct_answer: string|null`; `clarifying_question: string|null`; `reply_verdict: 'answered'|'unclear'|'unrelated'|null`; `steps: [{id, task, depends_on: string[], expected_output}]`. Each field has a `.describe()` hint.
- `capabilitySummary(tools: ToolInfo[])`: one line per allowlisted tool, `- <first sentence of description>`, or "No tools are available.".
- `instructions(capabilities, maxSteps)` (internal) is the system prompt. Summary:
  - Role: planner for a crypto wallet assistant. It runs no tools; an executor runs each step using the listed capabilities.
  - **Placeholders** (`<Placeholder_Public_address1>`, `_Eth_name`, `_Contact_name`, `_Number`, `_Transaction_hash`, `<Resolved1>`) are complete, valid values. Copy them verbatim and never ask about them.
  - Never invent values. Steps are plain language, name no tools, and are self-contained (references like "the other wallet" are resolved from history). Related work is grouped, up to `maxSteps` steps, and `depends_on` refers only to earlier steps.
  - Live data never goes in `direct_answer` unless it appeared in an earlier assistant message. Greetings and general knowledge get `direct_answer`.
  - Sending funds means planning a **propose** step (the user signs in their own wallet). A dry run is for "what would happen". Things that are impossible (signing yourself, private keys) get a `direct_answer` explanation.
  - ASKING THE USER: one short `clarifying_question` only when the information is missing and cannot be looked up. Never ask just to confirm. At most one of `direct_answer`/`clarifying_question`/`steps`.
  - CLARIFICATION REPLIES: with PENDING QUESTION + USER REPLY, set `reply_verdict`. `answered` → plan normally. `unclear`/`unrelated` → no steps. With no pending question the verdict must be null.
- `PlannerInput extends AgentCallOptions { request; history: ChatMessage[]; clarifications; pending: {question, reply}|null }`. `interface Planner { plan(input): Promise<Plan> }`.
- `plannerMessage(input)`: the plain request when there are no clarifications or pending question. Otherwise labelled blocks: `ORIGINAL REQUEST:`, `ANSWERED CLARIFICATIONS:` (`- Q:/A:`), `PENDING QUESTION:`, `USER REPLY:`.
- `JSON_REPLY_NOTE` spells out the JSON shape for the text-mode fallback.
- `parsePlanText(text)`: takes the outermost `{…}`, then `JSON.parse`, then `PlanSchema.safeParse`. It throws `Planner reply contained no JSON object`, `…was not valid JSON`, or `…did not match the plan schema: <first issue>`.
- `createPlanner({model, tools, maxSteps})`:
  - Builds `Agent "Planner"` (`outputType: PlanSchema`, provider JSON/structured mode) and `Agent "PlannerText"` (instructions + `JSON_REPLY_NOTE`, free text).
  - `plan()` input: history as `user()`/`assistant()` items, then `user(plannerMessage)`. Run options: `maxTurns: 1`, `signal?`, `context: host?`.
  - Attempts 1–2 use the structured agent: `finalOutput` (throws "Planner returned no plan" if empty) goes through `validatePlan`. Attempt 3 uses the text agent with `parsePlanText` and `validatePlan`.
  - Each failure is logged to stderr as `[planner] attempt N failed: …`. An abort stops the retries. After 3 failures it rethrows the last error.
- `validatePlan(plan, maxSteps, hasPendingQuestion=false)` normalises to exactly one outcome. Precedence: reply not answered > clarifying_question > direct_answer > steps.
  - `reply_verdict` = `hasPending ? (plan.reply_verdict ?? 'answered') : null`.
  - For `unclear`/`unrelated` the outcome fields are cleared.
  - Throws `Plan has no direct answer, no question and no steps`, `Plan has N steps (max M)`, `Duplicate step id X`, or `Step X depends on Y, which is not an earlier step`.

### 4.7 `src/agent/executor.ts`
- `ExecutorOutput` (zod): `status: 'success'|'failed'|'needs_input'`, `output: string|null`, `error: string|null`, `question?: string|null`, `reply_verdict?: …|null`.
- `ExecutorResult`: same fields, with `question` and `reply_verdict` non-optional (nullable).
- `INSTRUCTIONS` (system prompt) summary:
  - Complete exactly one task using the tools. **Must** call the tool to act (it names `propose_transaction`, `simulate_transaction`, `read_chain`). Never claim a proposal or ticket without calling the tool and receiving a `ticketId`. Tool errors or denials → `failed` with the exact error.
  - Placeholder catalogue (adds `_Email_id`, `_Phone_number`). Placeholders go verbatim into args, including number fields, as quoted strings (`"chain_id": "<Placeholder_Number1>"`). Never ask for or doubt them, and copy placeholders that appear in results.
  - No invented values. Integer units such as wei stay as strings. After an error the model may fix the *form* of the call once, but must never substitute user-given values (chain, address, amount); otherwise `failed`, mentioning what the error suggests.
  - Scope: only this task; use the earlier-step context without redoing it.
  - `needs_input` only for a value that is truly missing, asked before calling tools.
  - With "You asked the user"/"User replied" in the input, set `reply_verdict` (unclear/unrelated → `needs_input`).
  - Reply with ONLY the JSON object.
- `parseExecutorReply(text, hasPendingQuestion=false)`:
  - Parses the outermost `{…}` with `ExecutorOutput.safeParse` and passes it to `normalise`.
  - If the text is not valid JSON or does not match the schema but is non-empty, it becomes `{status:'success', output: <whole text>}`. Unstructured text is treated as success.
  - Empty text → `failed` with "Executor returned no output".
- `normalise(r, hasPending)` (internal):
  - `reply_verdict` = `hasPending ? (r.reply_verdict ?? 'answered') : null`. `question` is trimmed, or null.
  - `needs_input` without a question and without an unclear/unrelated verdict → `failed` with "Executor asked for input without a question".
- `ExecutorInput extends AgentCallOptions { task; context: string|null; clarifications; pending }`.
- `executorMessage(input)`: `Task: …`, then `Results from earlier steps:`, `Earlier answers from the user:` (Q/A), and `You asked the user: …\nUser replied: …`.
- `ToolEvents { onToolStart?(name, args); onToolEnd?(name, result) }`. `interface Executor { execute(input): Promise<ExecutorResult> }`.
- `MAX_ATTEMPTS = 3`. `isMalformedToolCall(msg)` matches `/failed to parse tool call arguments|tool_use_failed|tool call validation failed/i`.
- `createExecutor({model, mcpServers, maxTurns, events?})`:
  - `Agent "Executor"` with `mcpServers` and **no `outputType`**. Some providers (Groq) reject structured output combined with tools, so the reply is text that is validated in code.
  - The `agent_tool_start` hook adds the run-context object to the `toolStarted` WeakSet and calls `onToolStart(name, arguments)`. The `agent_tool_end` hook calls `onToolEnd`.
  - `execute()` loops. Each attempt gets a fresh context object (`{...host}` or `{}`) and calls `run(agent, executorMessage, {maxTurns, signal?, context})`, then `parseExecutorReply(finalOutput, pending!==null)`.
  - On a thrown error it retries only if `attempt < 3`, the run is not aborted, the error is a malformed tool call, and no tool started in that attempt. Retries log the JSON warning `executor_retry` to stderr.
  - Otherwise it **returns** (does not throw) `{status:'failed', error: message}`. Exceeding `maxTurns` (an SDK error) also ends up here.

### 4.8 `src/agent/answerer.ts`
- `INSTRUCTIONS` summary:
  - Use only facts from the step results and clarifications, and respect the user's choices.
  - Keep exact numbers. Show wei together with ETH (1 ETH = 10^18 wei).
  - A proposed transaction is "ready for review", to be approved and signed on the **Activity page**. Give the **ticketId**, and never say it was sent.
  - A simulation-only run means nothing was proposed or sent; report the findings.
  - Explain policy or simulation stops in plain words. Be concise.
- `interface Answerer { answer(request, stepSummary, clarifications, call?): Promise<string> }`.
- `createAnswerer({model})`: `Agent "Answerer"`. The input is `User request: …` + optional `User clarifications:` (Q/A) + `Step results:\n<summary>`, run with `maxTurns: 1`, `signal?` and `context: host?`. It returns `finalOutput ?? ""`. The Answerer gets no chat history.

### 4.9 `src/adapters/stdio-tool-provider.ts`
- `StdioToolProviderOptions { command; args; cwd; allowedTools; env?; name? }`.
- `class StdioToolProvider implements ToolProvider`:
  - The constructor throws `StdioToolProvider needs a non-empty allowlist` if the list is empty. It builds `createMCPToolStaticFilter({allowed})` and `new MCPServerStdio({name: name ?? 'wallet-tools', command, args, cwd: path.resolve(cwd), cacheToolsList: true, env? (only if non-empty), toolFilter?})`. Per the file's comment, the SDK merges `env` over its minimal default environment, so the child does not inherit the agent's `OPENAI_API_KEY`. The child loads `core/.env` itself via `--env-file-if-exists=.env`.
  - `connect()` spawns the process, lists tools, warns on stderr about allowlisted tools the server does not offer, and logs the allowed set.
  - `listTools()`: `server.listTools()` filtered by the allowlist → `{name, description ?? ''}`. The SDK applies `toolFilter` only when building an agent's tools, so the same filter is applied here for discovery.
  - `servers()` → `[server]`. `close()` → `server.close()`.

### 4.10 `src/adapters/resolving-mcp-server.ts`
- Constants:
  - `HOST_KEY = "__wallet_agent_host"` is a private in-process `_meta` key. It is never forwarded as-is.
  - `HOST_META_KEY = "wallet-agent/host"` (exported) must match `core/src/mcp/host_context.ts`.
  - `SELF_RESOLVING_TOOLS = {"reference_calculator"}`.
- `CallHost { userId; chatSessionId; walletAddress?; turnId? }`. The firewall verdict is deliberately not included.
- `hostMeta(ctx: MCPToolMetaContext)`: reads `ctx.runContext.context` (the TurnHost copy). If `userId` and `chatSessionId` are present it returns `{[HOST_KEY]: CallHost}`, else null (for example in the CLI).
- `wireMeta(meta)`: if `meta[HOST_KEY]` is valid → `{[HOST_META_KEY]: host}`, else null.
- `withHostMeta(inner): MCPServer` is a delegating wrapper. It copies `name`, `cacheToolsList` and `toolFilter`, sets `toolMetaResolver: hostMeta`, and its `callTool(name, args, meta, opts)` sends `wireMeta(meta)` as `_meta`. Only the caller identity reaches the child, never anything the model wrote.
- `relaxSchema(schema)` (internal, recursive):
  - String fields that have `pattern`/`format` lose them, and `PLACEHOLDER_NOTE` is appended to the description.
  - `integer`/`number` fields become `[type, "string"]`, lose `minimum`/`maximum`/`exclusive*`/`multipleOf`, and get `NUMBER_PLACEHOLDER_NOTE` appended.
- `coerceNumbers(value, schema)` (exported): after resolution, a string that matches `INTEGER` (`^-?\d+$`) and is a safe integer, in a field declared `type:'integer'`, becomes a number. The same applies with `DECIMAL` (`^-?\d+(\.\d+)?$`) for finite `type:'number'` fields. It recurses into arrays (`items`) and objects (`properties`). Unknown keys and unresolved placeholders are left unchanged. `anyOf`/`oneOf` are not handled.
- `scopeFrom(meta)` → `ChatScope {userId, chatSessionId}` from the private key, or null.
- `withReferenceGate(inner, gate): MCPServer`:
  - `schemas` caches each tool's **original** input schema; `schemaOf(tool)` lazily calls `inner.listTools()`.
  - `listTools()` records the original schemas and returns the tools with relaxed schemas.
  - `callTool(name, args, meta, opts)`:
    1. With no scope it passes straight through, with no resolve and no mask.
    2. For a tool in `SELF_RESOLVING_TOOLS` the args are passed unchanged; the tool resolves through the gate itself, using the `_meta` caller.
    3. Otherwise it calls `gate.resolveArgs(args, scope)`. On `{ok:false}` it returns `[{type:'text', text: JSON.stringify({error:{code, message}})}]` to the model **without calling the tool**. On success it runs `coerceNumbers(resolved.args, originalSchema)` and then `inner.callTool`.
    4. Every `text` content item of the result goes through `gate.maskOutput(text, scope)`. Non-text items pass through unchanged.

### 4.11 `src/adapters/model-provider.ts`
- `configureModelProvider(config)`:
  - Calls `requireApiKey` (which throws), then `setDefaultOpenAIClient(new OpenAI({apiKey, baseURL?}))` and `setOpenAIAPI(api)`.
  - If `baseURL` is set it also calls `setTracingDisabled(true)` (traces would be uploaded with a non-OpenAI key).
  - Logs `[model] <model> via <baseURL|api.openai.com> (<api>)` to stderr.
  - Global side effects: SDK-wide default client and API.

### 4.12 `src/ports/state-store.ts`
Types:
- `MessageRole` = `'user'|'assistant'`.
- `ChatMessage {role, content, createdAt}`.
- `PlanStep {id, task, depends_on, expected_output}`.
- `ReplyVerdict`; `Plan {goal, direct_answer, clarifying_question, reply_verdict, steps}`.
- `StepStatus` = `'success'|'failed'`; `StepResult {status, output, error}`.
- `RunStatus` = `'completed'|'failed'|'cancelled'|'expired'`.
- `PendingKind` = `'planner_question'|'executor_question'`.
- `Clarification {kind, stepId, question, answer}`.
- `WaitState {kind, stepId, question, questionsAsked, reaskCount, clarifications}`.
- `WaitingRun extends WaitState {runId, sessionId, userMessage, plan, waitingSince, completedSteps: Record<id, StepResult>}`.
- `RunMeta {firewallVerdict, firewallTraceId}`.

`interface StateStore` is synchronous by design ("never hold a write open across an await"):

| Method | Contract |
|---|---|
| `ensureSession(id)` | upsert the session row |
| `appendMessage(id, role, content, runId?)` | only user prompts, final answers and agent questions, never tool output |
| `loadRecentMessages(id, limit)` | last `limit` messages, oldest first |
| `createRun(id, userMessage, meta?)` → runId | |
| `savePlan(runId, plan)` | |
| `saveStepResult(runId, stepId, result, startedAt, finishedAt)` | |
| `finishRun(runId, status, finalAnswer, error)` | |
| `getWaitingRun(id)` | the most recent waiting run of the session |
| `claimWaitingRun(runId)` → bool | atomic waiting → running |
| `setWaiting(runId, wait)` | status waiting, store question and counters, restart the clock |
| `saveClarifications(runId, list)` | |
| `close()` | |

### 4.13 `src/ports/tool-provider.ts`
`ToolInfo {name, description}`; `ToolProvider { connect(); listTools(): ToolInfo[] (allowlisted); servers(): MCPServer[] (already filtered); close() }`.

### 4.14 `src/adapters/agent-runs-sql.ts`
This is pure SQL with no DB handle. It is shared by `LocalSqliteStore` and `CoreDbStateStore`.
- `SELECT_WAITING_RUN`: the pending columns of the newest `agent_runs` row with `session_id=? AND status='waiting'` (`ORDER BY started_at DESC LIMIT 1`).
- `SELECT_COMPLETED_STEPS`: `step_id, status, output, error` from `agent_steps` where `run_id=? AND status='success'`.
- `CLAIM_WAITING_RUN`: `UPDATE agent_runs SET status='running' WHERE id=? AND status='waiting'`. Exactly 1 changed row means the claim was won.
- `SET_WAITING`: sets status `waiting` and all pending columns (named params `@kind @stepId @question @now @questionsAsked @reaskCount @clarifications @runId`) `WHERE id=@runId AND status='running'`. If the run is not running it is a silent no-op.
- `SAVE_CLARIFICATIONS`: `UPDATE agent_runs SET clarifications_json=? WHERE id=?`.
- `WaitingRunRow`, `StepRow` (row shapes). `StoredClarification` is snake_case `{kind, step_id, question, answer}`.
- `encodeClarifications(list)` / `decodeClarifications(json)` convert between camelCase and snake_case JSON.
- `decodePlan(json|null)`: defaults `direct_answer`, `clarifying_question` and `reply_verdict` to null for plans saved before clarification support.
- `setWaitingParams(runId, wait)`: the named-param object, with `now: Date.now()`.
- `toWaitingRun(row, steps)` maps a row and its successful steps to a `WaitingRun`.

### 4.15 `src/adapters/core-db-store.ts`
- `CoreDbStateStoreOptions { coreRoot; testOverrides?: {dbPath, keyProvider}; ownsDatabase? (default true) }`.
- `REQUIRED_MIGRATIONS = ['create_agent_tables', 'agent_runs_clarification', 'agent_chat_ownership']`.
- Constructor: if it owns the DB it calls `#open`. It then counts the required names in `schema_migrations` and throws `core DB is missing agent migrations (…)` unless all 3 are present.
- `#open(opts)`:
  - Parses `coreRoot/.env` (not `process.env`, which holds the LLM key) and overrides `APP_DB_PATH` in tests.
  - `loadCoreConfig(coreEnv)`, then `initDatabase({config, logger: createLogger(config.log, {service:'agent'}), keyProvider?})`. This opens or creates the SQLCipher DB, takes the key from the OS keyring inside core, and applies pending migrations.
  - Logs `[store] core-db <path>`.
- Methods use only `query`/`queryOne`/`execute`/`transaction`, never `getDb()`:
  - `ensureSession`: `INSERT … ON CONFLICT(id) DO UPDATE SET updated_at`. It does **not** set `agent_sessions.user_id`; core's `createChatSession` sets it when the chat is created.
  - `appendMessage` inserts into `agent_messages` (with `run_id` or NULL).
  - `loadRecentMessages`: `ORDER BY id DESC LIMIT ?`, reversed. `limit<=0` → `[]`.
  - `createRun`: UUID id, `status='running'`, plus `firewall_verdict` and `firewall_trace_id` from `meta` (or NULL).
  - `savePlan`: in one transaction, `plan_json` plus one `agent_steps` row per step (`position`=index, `depends_on_json`, `status='pending'`).
  - `saveStepResult`: updates status, output, error and timestamps.
  - `finishRun`: in one transaction, updates the run (status, final_answer, error, finished_at) and marks still-`pending` steps `skipped`.
  - `getWaitingRun`, `claimWaitingRun`, `setWaiting` and `saveClarifications` use the shared SQL.
  - `close()` calls `closeDatabase()` only if it owns the DB.
- **Sharing core's DB in-process**: `chat-runtime` constructs it with `ownsDatabase:false`. The server has already called `initDatabase()` and closes the DB last at shutdown. The helpers are imported from the same `core/src/db/index.ts` file, so the store uses the server's single connection. The MCP child opens the same DB file in its own process (per `core/src/mcp/server.ts`, `host.close()` closes "the app database").

### 4.16 `src/adapters/local-sqlite-store.ts`
- `RUNS_COLUMNS`/`SCHEMA` create `agent_sessions`, `agent_messages` (+ index `agent_messages_session`), `agent_runs` (+ index `agent_runs_session`) and `agent_steps`, all `STRICT` and `IF NOT EXISTS`. The columns mirror core's migrations 5 and 12, **without** `agent_sessions.user_id` and **without** `agent_runs.firewall_verdict/firewall_trace_id`.
- Constructor: creates the parent dir (unless `:memory:`), opens better-sqlite3, sets the pragmas `journal_mode=WAL`, `busy_timeout=5000` and `foreign_keys=ON`, runs `exec(SCHEMA)`, then `upgradeOldRunsTable()`.
- `upgradeOldRunsTable()` (private): if `agent_runs` lacks `questions_asked` it rebuilds the table:
  1. Turns `foreign_keys` OFF.
  2. In one transaction: create `agent_runs_new`, copy the 9 old columns, drop the old table, rename, recreate the index.
  3. Runs `foreign_key_check` and throws `agent_runs upgrade broke N foreign key(s)` on failure.
  4. Turns `foreign_keys` back ON in `finally`, and logs to stderr.
- The methods match `CoreDbStateStore` using prepared statements. `createRun` ignores `meta` (no firewall columns). `close()` closes the DB.

### 4.17 `src/adapters/in-memory-store.ts`
- `RunRow` (internal): `{sessionId, userMessage, status, startedAt, plan, steps: Map<id, StepResult & times>, finalAnswer, error, wait, clarifications}`.
- `class InMemoryStateStore`. The `runs` map is public (tests read it); `messages` is private.
  - `appendMessage` ignores `runId`. `createRun` ignores `meta`. `finishRun` does not mark steps skipped.
  - `getWaitingRun` picks the latest waiting run by `startedAt` and returns null if `wait` is unset. `completedSteps` holds only successful steps.
  - `claimWaitingRun` is a status check-and-set. `setWaiting` sets status, `wait` (with `waitingSince = Date.now()`) and clarifications. It does **not** check that the status is `running`, unlike the SQL.
  - The private `run(id)` throws `Unknown run <id>`. `close()` is a no-op.

### 4.18 `src/agent/Untitled-1`
This is a stray, git-tracked text file without an extension (added in commit `1158208`). It is not imported anywhere and is not matched by tsconfig `include` (`*.ts`). It contains informal Hinglish brainstorming notes:
- A pipeline outline: prompt → input firewall (local LLM, "locally chal raha hoga" = "will run locally") → LLM agents (planner, executor, "Grok") → MCP tools / "mcp-registry".
- Ideas: "rabby test", simulate, finding USDC or other ERC-20 contract addresses by name (possibly several addresses), an Etherscan link, local address holdings for famous tokens.
- Planning notes: a "specs table", "db table: final v2", an executor/planner diagram, logs on the frontend, a disclaimer page, "final json → simulation result".
- Execution table ideas ("Trxn status: trxn1, status, gas fees…", "exe1 → trx1, trx2, trx3"), and "tool redaction and the llm correctly tool call".
- Lines 57–89 are blank.

### 4.19 Config and docs files
- `package.json` / `tsconfig.json`: see §3. tsconfig uses `strict`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax` and `isolatedModules`, and includes `src/**/*.ts` and `scripts/**/*.ts`.
- `.env.example`: see §5.4. `README.md`: the package overview. It drifts from the code in several places (§9).

## 5. Protocols & data formats

### 5.1 Plan JSON (Planner output, stored in `agent_runs.plan_json`)
```json
{ "goal": "string",
  "direct_answer": "string | null",
  "clarifying_question": "string | null",
  "reply_verdict": "answered | unclear | unrelated | null",
  "steps": [ { "id": "s1", "task": "string", "depends_on": ["s0"], "expected_output": "string" } ] }
```
After `validatePlan` exactly one of these holds: a not-answered verdict (no outcome), `clarifying_question`, `direct_answer`, or 1..`PLANNER_MAX_STEPS` steps with unique ids and backward-only `depends_on`.

### 5.2 Executor reply (text, parsed by code)
`{"status":"success|failed|needs_input","output":string|null,"error":string|null,"question":string|null,"reply_verdict":"answered|unclear|unrelated"|null}`

### 5.3 Events
- `OrchestratorEvent` (internal, CLI): see §4.5.
- `ChatEvent` (to core; core wraps each one as `{type:'chat.status', turnId, event}`): `planning`, `planned{steps}`, `step{index,total,state:'started'|'succeeded'|'failed'}`, `answering`, `resumed`, `previous_question_expired`.
- `ChatTurn` (to core): `{status:'completed'|'failed'|'waiting'|'cancelled', runId: string|null, text}`. The text may contain placeholders; core rehydrates it for the owner.
- MCP `_meta` per tool call (chat only): `{"wallet-agent/host": {userId, chatSessionId, walletAddress?, turnId?}}`. It is validated by `CallHostSchema` in `core/src/mcp/host_context.ts`; a malformed value is rejected, not ignored.
- Gate error returned to the model as tool text: `{"error":{"code":"…","message":"…"}}`.

### 5.4 Environment variables (`config.ts` `EnvSchema`; blank = unset)
| Var | Default (config.ts) | `.env.example` | Meaning |
|---|---|---|---|
| `OPENAI_API_KEY` | `""` | empty | LLM key; `requireApiKey` throws if empty |
| `OPENAI_MODEL` | `gpt-5-mini` | empty | model for all three agents |
| `OPENAI_BASE_URL` | unset (must be a URL) | empty | OpenAI-compatible server (e.g. Groq); null means OpenAI. Disables tracing |
| `OPENAI_API` | `chat_completions` if a base URL is set, else `responses` | empty | `responses` \| `chat_completions` |
| `OPENAI_AGENTS_DISABLE_TRACING` | not in schema | `1` | read by `@openai/agents` itself from `process.env` (CLI/scripts via `--env-file`). In chat-runtime the `.env` is not loaded into `process.env`; `setTracingDisabled(true)` is called instead |
| `MCP_COMMAND` | `node` | `node` | MCP server executable |
| `MCP_ARGS` | `["--env-file-if-exists=.env","--import","tsx","src/mcp/server.ts"]` | same | JSON array of strings |
| `MCP_CWD` | `../../core` | same | child cwd, relative to the package root |
| `MCP_ALLOWED_TOOLS` | `read_chain,get_abi,get_sol_code,fiat_fetch,build_txn,build_smart_txn,get_sol_code,resolve,reference_calculator,extract,propose_transaction,execution_status,simulate_transaction,simulation_result,execution_transactions` | `read_chain,get_abi,get_sol_code,fiat_fetch,propose_transaction,simulate_transaction,simulation_result,execution_status,execution_transactions` | CSV allowlist (SDK static filter). Empty → refuse to start |
| `MCP_HOST_USER_ID` | unset (≤1024) | commented | CLI identity for transaction tools (forwarded to the child env) |
| `MCP_HOST_SESSION_ID` | unset (≤1024); the CLI fills it with its session id | not listed | |
| `MCP_HOST_WALLET_ID` | unset (≤1024) | commented | |
| `MCP_HOST_SOURCE` | unset (≤64) | not listed | |
| `MCP_HOST_ACCOUNT_ADDRESS` | unset, `^0x[0-9a-fA-F]{40}$` | commented | |
| `MCP_HOST_ACCOUNT_TYPE` | unset; `eoa`\|`simple`\|`kernel` | commented `eoa` | |
| `STORE` | `core-db` | `core-db` | `memory` \| `sqlite` \| `core-db`. Forced to `core-db` in chat-runtime |
| `SQLITE_PATH` | `./data/agent.db` | same | file for `STORE=sqlite` |
| `CORE_ROOT` | `../../core` | not listed | core folder (its `.env` is read for `core-db`) |
| `HISTORY_LIMIT` | `10` (0–100) | `10` | messages loaded per turn for the Planner |
| `EXECUTOR_MAX_TURNS` | `6` (1–50) | `6` | SDK `maxTurns` per executor step |
| `PLANNER_MAX_STEPS` | `6` (1–20) | `6` | max plan steps |
| `CLARIFY_TTL_MS` | `180000` (≥10000) | `180000` | a waiting run expires when the next message arrives after this |
| `CLARIFY_MAX_QUESTIONS` | `2` (1–5) | `2` | distinct questions per run before it is cancelled |

Core-side: `CHAT_AGENT_MODULE` (core env, default `../agents/openai-sdk/src/chat-runtime.ts`, relative to `core/`) selects the runtime module.

### 5.5 DB tables (core app DB; migrations in `core/src/db/migrations/index.ts`)
- `agent_sessions(id PK, created_at, updated_at, user_id)`. `user_id` was added by migration 15 `add_agent_sessions_user_id` and is written by core.
- `agent_messages(id AUTOINCREMENT, session_id → agent_sessions, run_id → agent_runs NULL, role CHECK user|assistant, content, created_at)`, index `(session_id, id)`.
- `agent_runs(id PK, session_id, user_message, status CHECK running|waiting|completed|failed|cancelled|expired, plan_json, final_answer, error, started_at, finished_at, pending_kind CHECK planner_question|executor_question, pending_step_id, pending_question, waiting_since, questions_asked DEFAULT 0, reask_count DEFAULT 0, clarifications_json DEFAULT '[]' CHECK json_valid, firewall_verdict CHECK ALLOW|SUSPICIOUS, firewall_trace_id)`, index `(session_id, started_at)`. Created in v5 `create_agent_tables`, rebuilt in v12 `agent_runs_clarification`, and given its firewall columns in v22 `agent_chat_ownership`.
- `agent_steps(run_id, step_id, position, task, depends_on_json, expected_output, status CHECK pending|success|failed|skipped, output, error, started_at, finished_at, PK(run_id, step_id))`.
- All times are epoch ms; JSON is stored as TEXT.
- Run status lifecycle: `running` → (`waiting` ⇄ `running`)* → `completed` | `failed` | `cancelled` | `expired`. Step lifecycle: `pending` → `success` | `failed` | `skipped`.
- Core's `recoverInterruptedRuns()` marks `running` runs `failed` (`error='interrupted'`) at server start. `waiting` runs are left alone.

## 6. Interactions with other modules

**A. Normal turn (chat)**
1. A client sends `chat.send` over WS. `ChatService.send` (core) checks ownership and limits, starts a `RunRegistry` turn, and sets up a signal (stop + `CHAT_RUN_TIMEOUT_MS`).
2. Core runs the input firewall. On BLOCK it stops there. On ALLOW/SUSPICIOUS it calls `runtime.handle(sanitizedPrompt, {userId, chatSessionId, turnId, firewall, walletAddress?}, {signal, onEvent})`.
3. `Orchestrator.handle`: `ensureSession`, no waiting run, so `start`. That loads history, appends the user message and creates the run (with the firewall verdict and trace id).
4. Planner LLM call (structured, up to 3 attempts), then `savePlan` and `agent_steps` rows. Core receives `chat.status planning/planned`.
5. For each step the Executor LLM runs with tools. Each tool call goes SDK → `withReferenceGate` (`resolveArgs` via core vault, coerce numbers) → `withHostMeta` (`_meta wallet-agent/host`) → stdio child → `defineTool` runs the handler under `callHostScope`. The output is masked back to placeholders. Then `saveStepResult`. Core receives `chat.status step started/succeeded`.
6. The Answerer LLM writes the answer. `finishRun('completed')` and the assistant message is appended. `ChatTurn{completed, runId, text}`.
7. Core rehydrates placeholders for the owner and emits `chat.answer`.

**B. Question/answer turn**
1. A turn's Planner returns `clarifying_question` (or a step's Executor returns `needs_input`). `askUser` → `setWaiting` (status `waiting`, `pending_*`, `waiting_since`), and the question is appended. `ChatTurn{waiting, text: question}`. Core emits `chat.question`.
2. The user's next `chat.send` in the same chat goes through the firewall again, then `handle`. `getWaitingRun` finds the run. If it is past `CLARIFY_TTL_MS` it is marked `expired` (event `previous_question_expired`) and the message starts a new run.
3. Otherwise `resume` → `claimWaitingRun` (atomic). The reply is appended with the run id, and core receives `resumed`.
4. For a planner question the Planner re-runs with ORIGINAL REQUEST + clarifications + PENDING QUESTION + USER REPLY. For an executor question, steps continue from the asking step: earlier successful steps are reused from `agent_steps` and that step re-runs with "You asked / User replied".
5. Verdict `answered` → the clarification is recorded and the run continues. `unclear`/`unrelated` → `reask`: the 1st time re-ask, the 2nd time a final warning mentioning `/cancel`, the 3rd time cancel. A new distinct question beyond `CLARIFY_MAX_QUESTIONS` → cancel.

**C. Cancel**
- *Running turn*: core's `ChatService.cancel` finds the active `RunRegistry` turn and stops it, which aborts the signal. The orchestrator checks the signal at each phase boundary, and the SDK calls receive it. The current step is saved as `failed:aborted`, and the run finishes as `cancelled` with "Stopped.". Core emits `chat.answer` with status cancelled, or `CHAT_TIMEOUT` on timeout.
- *Waiting question*: `ChatService.cancel` (no active turn) → `runtime.cancelWaiting({userId, chatSessionId})`. If a run is waiting → `handle(chatSessionId, '/cancel')` → `cancelCommand` → `finishRun('cancelled', 'cancelled by user')`. This returns a `ChatTurn` and core returns `{cancelled:'question', text}`. If nothing is waiting → `null` → `{cancelled:'nothing'}`.
- *Typed `/cancel`*: a chat message whose text is `/cancel` goes through the same `cancelCommand` path inside `handle`.

**D. Startup and shutdown**: `server.ts main()` runs `initDatabase()`, builds the reference gate, then `loadChatRuntime`, which spawns the MCP child before the server listens. If listen fails, it calls `runtime.close()` (child stopped) before `closeDatabase()`.

## 7. Error model
- **Startup** (throws out of `createChatAgentRuntime`/`createApp`, so the server fails to start): invalid env (`ZodError`), empty allowlist, missing `OPENAI_API_KEY`, missing core agent migrations, MCP child spawn/connect failure, or the module not exporting `createChatAgentRuntime` (from core).
- **Turn**: `handle` resolves with a status and does not throw for LLM, tool or abort failures:
  - Planner failure after 3 attempts → `failed`, with a generic user text. The details go to `agent_runs.error` (`planner: …`) and stderr.
  - Executor exceptions are converted to `{status:'failed'}` (retried up to 3× only for malformed tool calls with no tool started). The step fails, then the run fails with "I couldn't complete step …". Note that this text includes the executor/tool error message.
  - Tool-level errors are seen by the model as tool output; the prompt tells it to report `failed`.
  - Gate resolution failure → a JSON error tool result; the tool is not called.
  - Answerer failure → `completed` with the raw step summary; `error` is `answerer: …`.
  - Abort → `cancelled` / "Stopped.".
  - Lost resume step → `failed`.
  - Store (DB) exceptions are not caught by the orchestrator, so they propagate out of `handle`. Core's `ChatService` catches them, emits `chat.error` and marks the turn failed.
- **Concurrency**: a double reply → `claimWaitingRun` false → "That question is already being answered." (status `waiting`, no write).
- **Logging**: stderr via `console.error` (`[model]`, `[tools]`, `[store]`, `[planner] attempt…`, the JSON `executor_retry`). Core's logger is used only for the "runtime ready" line.

## 8. Tests
No unit-test framework is used. All of the following are scripts.

**`scripts/offline-checks.ts`** (`npm run test:offline`): no LLM key is needed, but it spawns the real MCP child (needs `core/.env`) and makes a network RPC call.
1. Asserts that none of `FORBIDDEN` = `build_txn, build_smart_txn, resolve, reference_calculator, extract` is in the configured allowlist.
2. `listTools()` returns exactly the allowlist. The SDK's `getAllMcpTools` (with the filter applied) also returns exactly the allowlist, while the raw server still offers the forbidden tools.
3. A real `read_chain account_read` on chain 1 over stdio (output is printed, not asserted).
4. Orchestrator scenarios with scripted planner/executor/answerer stubs, run against **memory, sqlite and core-db** (encrypted temp DB with a random key; "restart" = close and reopen):
   - A: direct answer; dependent steps get only the dependency context; stop on the first failure; history length.
   - B: planner question → restart → answer; the original request is kept; the Answerer sees the clarifications; message order.
   - C: re-ask ladder (unclear → re-ask, unrelated → warning with `/cancel`, third → cancelled), then a fresh request works.
   - D: `/cancel`, and `/CANCEL` with nothing to cancel.
   - E: TTL expiry with an injected clock (179 s accepted, 181 s expired).
   - F: executor question mid-plan; s1 is not re-run; resume with pending Q/A.
   - G: question cap.
   - H: atomic claim.
5. `validatePlan` normalisation and error cases.
6. SQLite: WAL mode, all four terminal statuses present, no FK violations. The upgrade path from an old `agent_runs` table.
7. core-db:
   - The required migrations are present and there are no FK violations.
   - A non-owning store's `close()` leaves the shared DB open.
   - `clarifications_json` is stored in snake_case.
   - The file on disk is encrypted: no `SQLite format 3` header and no plaintext.
8. Per-turn options:
   - Concurrent turns get only their own events.
   - Already aborted → no planner call, run `cancelled`.
   - Aborted mid-step → s1 `failed: aborted`, s2 never runs.
   - Aborted while answering → `cancelled`.
   - The no-options path still works.
9. The `withReferenceGate` wrapper with a fake server and gate:
   - The toolFilter is preserved and the schema is relaxed.
   - The host flows run context → meta → gate, and args are resolved.
   - The output is masked.
   - Resolve failure → `REFERENCE_NOT_FOUND` text with no tool call.
   - No host → pass-through.
   - `coerceNumbers` cases.
   - `reference_calculator` args are passed through unchanged.
10. `parsePlanText` tolerance and errors. A planner exception yields a plain user message (no "400/schema"), with the details kept in `agent_runs.error` and not in chat memory.

**Live-LLM scripts** (need `OPENAI_API_KEY`; output is printed, not asserted):
- `step1-hello.ts`: one plain Agent call.
- `step2-executor.ts`: the Executor with real tools reads a balance; "Send 1 ETH to 0xabc" is expected to fail.
- `step3-planner.ts`: the Planner on 6 prompt types (single, dependent, grouped, no-tool, "impossible" send, greeting).
- `step4-orchestrator.ts`: the full flow on the in-memory store, then dumps the stored runs.
- `step5-sqlite.ts`: `STORE=sqlite` with a follow-up "What about the other wallet?", then reads messages and steps back from the file.
- `test-mcp-tools-direct.ts` (no npm script, no LLM): spawns the MCP child with a fixed `MCP_HOST_*` test identity. It calls `simulate_transaction` → `simulation_result` → `propose_transaction` → `execution_status` → `execution_transactions` for a 0.001 ETH native transfer on Sepolia (11155111) and prints the parsed JSON.

## 9. Notes & observations
1. **Allowlist default contradicts the docs and tests.** The `config.ts` default `MCP_ALLOWED_TOOLS` includes `build_txn`, `build_smart_txn`, `resolve`, `reference_calculator` and `extract` (and lists `get_sol_code` twice). `.env.example` and the README say those are deliberately excluded, and `offline-checks.ts` line 11 asserts that they are absent. With the variable unset, the offline checks fail at the first assertion and the Executor would see the write/extract tools.
2. The README's "Allowlisted (read-only)" list names only 4 tools. `.env.example` also allowlists the 5 transaction tools (`propose_transaction`, `simulate_transaction`, `simulation_result`, `execution_status`, `execution_transactions`).
3. **Migration numbering drift.** The README says `create_agent_tables` is "core migration 3" and the clarification columns are "migration 6"; `core-db-store.ts` and `agent-runs-sql.ts` say migrations "5 and 6". The actual versions are 5 (`create_agent_tables`) and 12 (`agent_runs_clarification`). `REQUIRED_MIGRATIONS` also needs v22 `agent_chat_ownership`, which despite its name only adds `firewall_verdict`/`firewall_trace_id` (ownership is v15 `add_agent_sessions_user_id`).
4. The README layout and diagram omit `chat-runtime.ts`, `resolving-mcp-server.ts`, `model-provider.ts` and `agent-runs-sql.ts`, and show the plan as `{goal, direct_answer, steps[]}` (no `clarifying_question`/`reply_verdict`).
5. **Stale test expectations.** `step2` expects "Send 1 ETH" to fail because "no write tool is visible", and `step3` labels sending as "impossible". The current prompts tell the Planner to plan a *propose* step and the Executor to call `propose_transaction`, and `.env.example` allowlists it. The offline-checks comment mentions excluding a `'transfer'` tool, which does not exist.
6. `offline-checks.ts` is called "offline / no key", but it requires the MCP child, `core/.env` and a live RPC for the `read_chain` call.
7. The migration 15 comment says "the agent fills [`user_id`] for new chats", but `CoreDbStateStore.ensureSession` never writes `user_id`; core's `createChatSession` does. A session first created by the agent CLI on core-db has `user_id` NULL.
8. `LocalSqliteStore` and `InMemoryStateStore` ignore `RunMeta`, so the firewall columns are absent or unused. `InMemoryStateStore.finishRun` does not mark steps `skipped`, `appendMessage` drops `runId`, and `setWaiting` does not require status `running`.
9. `eventMapper`: on an executor-question resume no `plan` event fires, so `step` events from `step_end` carry `total: 0` (from `step_start` the total is correct).
10. `cancelWaiting`: if the waiting run has expired, `handle('/cancel')` first expires it, then answers "There is nothing to cancel." and returns a non-null `ChatTurn` (`completed`, `runId: null`) rather than `null`. That path also writes two `agent_messages` rows.
11. `parseExecutorReply` treats any non-JSON, non-empty executor text as `success` with that text as output.
12. `capabilitySummary` uses `split(...)[0] ?? t.name`. For an empty description the first element is `""`, so the line is `- ` and the name is not used.
13. The Planner's capability summary is computed once in `createApp`. Server-side tool changes need a restart, because `cacheToolsList: true`.
14. The CLI path has no reference gate, no host and no input firewall. Tool identity comes from `MCP_HOST_*` in the child env, and placeholders are not resolved.
15. `createApp` does not close the store if `tools.connect()` throws.
16. `OPENAI_AGENTS_DISABLE_TRACING` is in `.env.example` but not in `EnvSchema`. It only takes effect where the `.env` is loaded into `process.env` (the npm scripts). `model-provider` disables tracing only when `OPENAI_BASE_URL` is set; `chat-runtime` always disables it.
17. The `@modelcontextprotocol/sdk` dependency is not imported directly by any file in this package.
18. `src/agent/Untitled-1` is unrelated personal notes committed under `src/agent/` (§4.18). It is dead content.
19. `agents/langgraph` and `agents/conformance` are README-only placeholders. No conformance scenarios exist.
20. The executor's error text from a failed step (which can include provider or tool messages) is shown to the user in "I couldn't complete step …". Only planner errors are hidden behind a generic message.
