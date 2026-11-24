# MCP tool server (`wallet-tools`, stdio)

## 1. Purpose & scope

`core/src/mcp` is the Model Context Protocol server through which the agent runtime's LLM reaches every wallet tool. It is a stdio MCP server named `wallet-tools` (version `1.0.0`) built on `@modelcontextprotocol/sdk` (`McpServer` + `StdioServerTransport`). It registers 14 tools from a single registry. `defineTool` wraps every tool so that results and errors share one shape, cancellation is handled the same way everywhere, and the per-call signed-in user is taken from the request's `_meta`. The tool adapters in `mcp_tools/` are thin. Most validate arguments with zod and delegate to implementations in `core/src/tools/**` (see [tools.md](tools.md)), or to the orchestrator, simulator, execution and repository layers. `host_runtime.ts` is the trusted composition layer: it gives the transaction tools and the reference calculator the runtimes they need (orchestrator `prepare()`, simulator fork pool, execution service, reference gate) and an identity that the model cannot set.

| File | Lines | Role |
|---|---|---|
| [server.ts](../../core/src/mcp/server.ts) | 44 | Process entry point: builds `McpServer`, registers tools, configures host runtimes, handles shutdown, connects stdio. |
| [registry.ts](../../core/src/mcp/registry.ts) | 177 | `tools: ToolDef[]`: the 14 `defineTool(...)` entries (name, description, schema, handler, `usesDb`). |
| [define_tool.ts](../../core/src/mcp/define_tool.ts) | 124 | `defineTool` wrapper: host-scope parsing, result serialization, error mapping, abort reporting (`tool_aborts`). |
| [host_context.ts](../../core/src/mcp/host_context.ts) | 49 | Per-call caller identity from `_meta["wallet-agent/host"]`, held in `AsyncLocalStorage`. |
| [host_runtime.ts](../../core/src/mcp/host_runtime.ts) | 346 | Wiring for the transaction tools and calculator: identity resolution, lazy orchestrator/simulator, execution service, reference gate. |
| [utils/errors.ts](../../core/src/mcp/utils/errors.ts) | 306 | `ToolError`, `ERROR_CATALOG`, payload type, cancellation helpers (`throwIfAborted`, `abortable`, `withTimeout`), `toToolError`. |
| [mcp_tools/build_txn.ts](../../core/src/mcp/mcp_tools/build_txn.ts) | 89 | Native ETH transfer tx object (`to`, hex `value`). |
| [mcp_tools/build_smart_txn.ts](../../core/src/mcp/mcp_tools/build_smart_txn.ts) | 152 | Contract-call tx object (viem ABI encode). |
| [mcp_tools/get_sol_code.ts](../../core/src/mcp/mcp_tools/get_sol_code.ts) | 311 | Etherscan verified source fetch plus function extraction (implemented entirely in this file). |
| [mcp_tools/resolve.ts](../../core/src/mcp/mcp_tools/resolve.ts) | 71 | Adapter for the session-scoped Resolve Tool (runtime injected). |
| [mcp_tools/fiat_fetch.ts](../../core/src/mcp/mcp_tools/fiat_fetch.ts) | 11 | Adapter → `fetchExchangeRate`. |
| [mcp_tools/reference_calculator.ts](../../core/src/mcp/mcp_tools/reference_calculator.ts) | 149 | References-only calculator; resolves placeholders via the reference gate; stores results as `<Placeholder_NumberN>` (name from the vault's number counter). |
| [mcp_tools/get_abi.ts](../../core/src/mcp/mcp_tools/get_abi.ts) | 26 | Adapter → `extractContractAbi`. |
| [mcp_tools/read_chain.ts](../../core/src/mcp/mcp_tools/read_chain.ts) | 5 | Re-export of the read_chain tool from `tools/read_chain_tool`. |
| [mcp_tools/extract.ts](../../core/src/mcp/mcp_tools/extract.ts) | 25 | Adapter → `extractContent` (headless browser crawl). |
| [mcp_tools/propose_transaction.ts](../../core/src/mcp/mcp_tools/propose_transaction.ts) | 186 | Orchestrator `prepare()` + record run/ticket; voids a ticket saved after a cancel. |
| [mcp_tools/simulate_transaction.ts](../../core/src/mcp/mcp_tools/simulate_transaction.ts) | 115 | Dry run of `prepare()`; stores in `simulation_results` only. |
| [mcp_tools/simulation_result.ts](../../core/src/mcp/mcp_tools/simulation_result.ts) | 98 | Look up or list the user's stored simulations / proposals. |
| [mcp_tools/execution_status.ts](../../core/src/mcp/mcp_tools/execution_status.ts) | 45 | Ticket status (status and counts only). |
| [mcp_tools/execution_transactions.ts](../../core/src/mcp/mcp_tools/execution_transactions.ts) | 79 | Per-step transaction statuses of a ticket. |
| [scripts/check-mcp.ts](../../core/scripts/check-mcp.ts) | 102 | `npm run mcp:check`: end-to-end smoke test over real stdio. |
| [test/mcp/cancellation.test.ts](../../core/test/mcp/cancellation.test.ts) | 419 | Cancellation, timeouts, abort records. |
| [test/mcp/execution-tools.test.ts](../../core/test/mcp/execution-tools.test.ts) | 325 | propose_transaction / execution_status. |
| [test/mcp/reference-calculator.test.ts](../../core/test/mcp/reference-calculator.test.ts) | 282 | Calculator parser, gate resolution, chat scoping. |
| [test/mcp/resolve.test.ts](../../core/test/mcp/resolve.test.ts) | 100 | resolve adapter context injection. |
| [test/mcp/sim-exec-tools.test.ts](../../core/test/mcp/sim-exec-tools.test.ts) | 383 | simulate/simulation_result/execution_transactions + host composition. |

## 2. Architecture

```
 agents/openai-sdk (parent process)
   StdioToolProvider ── spawns ──►  node --env-file-if-exists=.env --import tsx src/mcp/server.ts  (cwd core/)
   withHostMeta / withReferenceGate          │ stdin/stdout = MCP JSON-RPC, stderr = logs
        │ tools/call {name, arguments, _meta:{"wallet-agent/host":{userId,chatSessionId,walletAddress?,turnId?}}}
        ▼
 ┌──────────────────────────────── server.ts ───────────────────────────────────────────┐
 │ McpServer("wallet-tools") ── registerTool(name,{description,inputSchema},tool.run) ×14  │
 │   SDK: validates args vs z.object(shape) (fails → isError "MCP error -32602 ...")      │
 │        passes extra {signal, requestId, _meta}                                          │
 │ configureHostRuntimes() ──► host_runtime.ts (once at startup)                           │
 └───────────────────┬────────────────────────────────────────────────────────────────────┘
                     ▼
 ┌──────────────── define_tool.ts : ToolDef.run(args, extra) ──────────────────────────────┐
 │ throwIfAborted → parseCallHost(_meta) (null ⇒ INTERNAL_ERROR)                           │
 │ callHostScope(host, () => handler(args,{signal}))   [AsyncLocalStorage, host_context]    │
 │ throwIfAborted → text = string | JSON.stringify(result,null,2)                          │
 │ catch: signal.aborted ? cancelled(e) : toToolError(e) → {isError, content, structured}  │
 │        CANCELLED → reportAbort → recordToolAbort (usesDb only) + stderr line            │
 └───────────────────┬─────────────────────────────────────────────────────────────────────┘
                     ▼ handlers (mcp_tools/*)
  build_txn, build_smart_txn, get_sol_code ──► tools/contract_reference.getContractAddress (app DB)
  get_sol_code ──► fetch Etherscan v2 (ETHERSCAN_API_KEY)
  get_abi ──► tools/get_abi_fetch_standalone.extractContractAbi
  fiat_fetch ──► tools/fiat_exchange_rate.fetchExchangeRate
  extract ──► tools/extract/extract.extractContent
  read_chain ══ tools/read_chain_tool/src/mcp/read-chain-tool.readChain
  resolve ──► runtime.resolver.call (configureResolveMcpRuntime; NOT wired by host_runtime)
  reference_calculator ──► tools/calculator_relational.processReferenceExpression
        ├─ <Placeholder_NumberN> → ReferenceGate.resolveArgs (lazy vault container)
        └─ <Placeholder_NumberN> saved by the calculator → calculator_references (app DB, user+session scoped), checked first
  propose_transaction ─┐                     ┌─► lazyOrchestrator.prepare ─► createOrchestrator
  simulate_transaction ┴─ buildProposedIntent ┤     (pass-through resolver, allow-all access layer,
                                             │      policy adapter, ForkSessionPool simulator,
                                             │      approval/wallet execution refused)
                                             ├─ propose: recordPreparedRun (runs + ticket) / execution.reject
                                             └─ simulate: saveSimulationResult
  simulation_result ──► getSimulationResult / listSimulationResultsForUser / execution.getTicket
  execution_status, execution_transactions ──► ExecutionService.getTicket → toExecutionStatus
        identity for the 5 transaction tools: resolveCallIdentity(fallback)
          currentCallHost() → else MCP_HOST_* → else INTERNAL_ERROR
```

## 3. Public surface & dependencies

### 3a. Exports used by other modules

| Export | From | Used by |
|---|---|---|
| `ToolError`, `ErrorCode`, `ErrorDetail`, `ToolErrorPayload`, `cancelled`, `throwIfAborted`, `withTimeout`, `abortable` | `utils/errors.ts` | `core/src/tools/fiat_exchange_rate.ts`, `calculator_relational.ts`, `get_abi_fetch_standalone.ts`, `extract/extract.ts`, `read_chain_tool/src/errors.ts`, `read_chain_tool/src/mcp/read-chain-tool.ts` |
| `defineTool`, `ToolContext`, `ToolDef` | `define_tool.ts` | `tools/read_chain_tool/src/mcp/read-chain-tool.ts` (builds its own `readChainTool` for its tests) |
| `parseVaultNumber` | `mcp_tools/reference_calculator.ts` | `core/scripts/seed-test-placeholders.ts` |
| `HOST_META_KEY` value `"wallet-agent/host"` | `host_context.ts` | Duplicated as a string constant in `agents/openai-sdk/src/adapters/resolving-mcp-server.ts` (not imported) |
| The process itself (`src/mcp/server.ts`) | — | Spawned by `agents/openai-sdk` (`StdioToolProvider`, default `MCP_ARGS`) and by `core/scripts/check-mcp.ts` |

The `configure*Runtime` / `reset*RuntimeForTests` / `create*Runtime` functions are used only inside this module (`host_runtime.ts`) and by tests.

### 3b. Imports from other modules

| Module | What |
|---|---|
| `@modelcontextprotocol/sdk` | `McpServer`, `StdioServerTransport`, `CallToolResult` type |
| `zod` (v4) | all schemas |
| `viem` | `parseEther` (host_runtime, propose_transaction), `parseAbi`, `encodeFunctionData` (build_smart_txn) |
| `config/env.js` | `loadConfig`, `getConfig`, `setConfig`, `ConfigError`, `AppConfig` |
| `db/index.js` | `getDb`, `closeDatabase`, `execute`, `queryOne` |
| `logger/logger.js` | `createLogger`, `setLogger`, `Logger` |
| `repositories/tool-aborts.repository.js` | `recordToolAbort` |
| `repositories/execution-tickets` | `executionTicketStore` |
| `repositories/orchestrator-runs` | `getSimulationResult`, `listSimulationResultsForUser`, `saveSimulationResult`, `OrchestratorRunRecord` |
| `orchestrator/index.js` | `createOrchestrator`, `safeReasonCode`, types `HostContext`, `OrchestratorRun`, `OrchestratorResult`, `UnresolvedExecutionIntent` |
| `orchestrator/adapters/policy-engine.adapter.js` | `createPolicyEngineAdapter` |
| `policy/index.js` | `loadPolicyConfiguration` |
| `simulator/index.js` | `ExecutionAccountSchema`, `ExecutionStepSchema`, `ForkSessionPool`, `parseExecutionIntent`, `startSessionRuntime`, `ExecutionAccount` |
| `execution/index.js` | `createExecutionService`, `createConfiguredExecutionVerifier`, `recordPreparedRun`, `toExecutionStatus`, `ExecutionService`, `ExecutionStatus` |
| `chat/agent-runtime.js`, `chat/reference-gate.js`, `chat/vault-resolver.js`, `container.js` | `ChatScope`, `ReferenceGate`, `createReferenceGate`, `createVaultResolver`, `createVaultContainer` |
| `tools/**` | `getContractAddress`, `extractContent`, `fetchExchangeRate`, `extractContractAbi`, `readChain`/`ReadChainSchema`/`READ_CHAIN_DESCRIPTION`, `processReferenceExpression`/`isFirewallPlaceholder`/`DatabaseClient`, resolve_tool `Category`/types |

## 4. Per-file reference

### 4.1 server.ts

Top-level ES module script (top-level `await`), no exports.

- `const server = new McpServer({ name: "wallet-tools", version: "1.0.0" })`.
- Loop: `server.registerTool(tool.name, { description, inputSchema }, tool.run)` for each entry in `tools`. `inputSchema` is a zod **raw shape**. The SDK (v1.32.2, `zod-compat.objectFromShape`) wraps it in a plain `z.object(...)` and validates incoming arguments with it before `tool.run` is called.
- `const host = configureHostRuntimes()`. It writes one stderr line: `wallet-tools: transaction tools enabled (<TRANSACTION_TOOLS>; identity: per-call user, else MCP_HOST_*)` when `host.fallbackIdentity` is set, `... identity: per-call signed-in user only` when it is not, or `wallet-tools: transaction tools disabled: <reason>` when the runtimes are off.
- `stop()` (internal, idempotent through the `stopping` flag) runs `await host.close()`. A failure there logs `{"level":"error","event":"host_runtime_close_failed","cause":...}`. Then it calls `process.exit(0)`.
- Shutdown triggers: `process.once("SIGINT")`, `process.once("SIGTERM")`, `process.stdin.once("end")` (the client closed stdin).
- `await server.connect(new StdioServerTransport())`, then stderr `wallet-tools running with N tool(s)`.
- Invariant: nothing is written to stdout except the protocol. All logs go through `console.error` or loggers created with `fd: 2`.

### 4.2 registry.ts

`export const tools: ToolDef[]` holds the 14 `defineTool` entries, in registration order. Each one passes `<Schema>.shape` as `inputSchema`. The descriptions are what the model sees (verbatim text in the source). The full catalogue is in §4.7.

| # | name | usesDb | handler (file → function) |
|---|---|---|---|
| 1 | `build_txn` | true | build_txn.ts → `buildTxn` |
| 2 | `build_smart_txn` | true | build_smart_txn.ts → `buildSmartTxn` |
| 3 | `get_sol_code` | true | get_sol_code.ts → `getSolCode` |
| 4 | `resolve` | true | resolve.ts → `resolveMcp` |
| 5 | `fiat_fetch` | false | fiat_fetch.ts → `fiatFetch` |
| 6 | `reference_calculator` | true | reference_calculator.ts → `referenceCalculator` |
| 7 | `get_abi` | false | get_abi.ts → `getAbi` |
| 8 | `read_chain` | false | read_chain.ts (re-export) → `readChain` |
| 9 | `extract` | false | extract.ts → `extract` |
| 10 | `propose_transaction` | false | propose_transaction.ts → `proposeTransaction` |
| 11 | `execution_status` | false | execution_status.ts → `executionStatus` |
| 12 | `simulate_transaction` | false | simulate_transaction.ts → `simulateTransaction` |
| 13 | `simulation_result` | false | simulation_result.ts → `simulationResult` |
| 14 | `execution_transactions` | false | execution_transactions.ts → `executionTransactions` |

### 4.3 define_tool.ts

**Types**

| Type | Fields |
|---|---|
| `ToolContext` | `signal?: AbortSignal`, aborted when the client cancels or the connection closes |
| `ToolCallExtra` | `signal?`, `requestId?: string \| number`, `_meta?: Record<string, unknown>` (the subset of the SDK's per-request `extra` that tools use) |
| `ToolDef` | `name`, `description`, `inputSchema: ZodRawShape`, `usesDb: boolean`, `run(args, extra?) => Promise<CallToolResult>` |

**`defineTool<S, R>(def: { name; description; inputSchema: S; usesDb?; handler(args: z.infer<z.ZodObject<S>>, ctx: ToolContext) => Promise<R> }): ToolDef`**

- `usesDb = def.usesDb === true`.
- `run(args, extra)`:
  1. `signal = extra?.signal`; `started = performance.now()`.
  2. `throwIfAborted(signal)`: an already-cancelled call never reaches the handler.
  3. `host = parseCallHost(extra?._meta)`. `null` (key present but malformed) throws `ToolError("INTERNAL_ERROR", "This call's user context is invalid.")` with cause `malformed wallet-agent/host in _meta`. `undefined` (no key) is allowed.
  4. `result = await callHostScope(host, () => def.handler(args, signal ? { signal } : {}))`. The handler, and everything it awaits, sees `currentCallHost() === host`.
  5. `throwIfAborted(signal)` again. A result that finished after the cancel is turned into CANCELLED, because the SDK drops it anyway.
  6. Success: `{ content: [{ type: "text", text }] }`, where `text` is the result if it is a string, otherwise `JSON.stringify(result, null, 2)`. There is no `structuredContent` on success.
  7. Any throw: `err = signal?.aborted ? cancelled(e) : toToolError(e)`, `error = err.toPayload()`. If `err.code === "CANCELLED"`, `reportAbort(...)` runs. A JSON log line goes to stderr: `{ level, tool, requestId: randomUUID(), ...payload, cause: stack|message|cause }`, where level is `error` for INTERNAL_ERROR, `info` for CANCELLED and `warn` otherwise. The call returns `{ isError: true, content: [{ type: "text", text: JSON.stringify({ error }, null, 2) }], structuredContent: { error } }`.
- `args` is passed to the handler as received. `run` itself does no zod parsing: the SDK validates upstream, and handlers re-parse.

**`reportAbort(tool, usesDb, extra, durationMs): void`** (internal)

- `requestId = extra?.requestId ?? null`.
- If `usesDb`: `recordToolAbort({ tool, requestId, reason: extra?.signal?.reason, durationMs })` inserts into the `tool_aborts` table and sets `recorded = true`. On a throw it sets `recorded = "failed"` and logs `{level:"error", event:"tool_abort_record_failed", tool, requestId, cause}`.
- It always logs `{level:"info", event:"tool_aborted", tool, requestId, durationMs, usesDb, recorded}`.
- It never throws, so the call's result is unchanged. The repository keeps only plain-string reasons, single-lined and cut to 200 chars (`MAX_ABORT_REASON_LENGTH`), and clamps `durationMs` at 0 or above.

### 4.4 host_context.ts

- `HOST_META_KEY = "wallet-agent/host"`. A comment says to keep it in sync with `agents/openai-sdk/.../resolving-mcp-server.ts`.
- `Id = z.string().trim().min(1).max(1024)`.
- `CallHostSchema` (not exported): `{ userId: Id, chatSessionId: Id, walletAddress?: /^0x[0-9a-fA-F]{40}$/, turnId?: Id }`. It is a non-strict object, so extra keys are stripped.
- `type CallHost = z.infer<typeof CallHostSchema>`.
- `scope = new AsyncLocalStorage<CallHost | undefined>()` (module-global).
- `currentCallHost(): CallHost | undefined` returns `scope.getStore()`.
- `callHostScope<T>(host, fn): Promise<T>` returns `scope.run(host, fn)`.
- `parseCallHost(meta: unknown): CallHost | undefined | null`:
  - `undefined` when `meta` is falsy or not an object, or when `meta[HOST_META_KEY] === undefined`. This means there is no host.
  - `null` when the key is present but fails `CallHostSchema` (for example `{userId:""}` or a bare string). defineTool turns this into INTERNAL_ERROR, so a broken host never falls back to another identity.
  - Otherwise the parsed `CallHost`.
- Security invariant (from comments): the model controls only `arguments`, never `_meta`, so it cannot choose the identity.

### 4.5 host_runtime.ts

**Constants and types**

- `TRANSACTION_TOOLS = ["propose_transaction","simulate_transaction","simulation_result","execution_status","execution_transactions"] as const`. It is used only for the startup log line.
- `HostIdentity { context: HostContext; account?: ExecutionAccount }`. `HostContext` = `{ userId, walletId, sessionId, source }` (orchestrator).
- `HostRuntime { enabled; reason?; fallbackIdentity; close(): Promise<void> }`.
- `HostRuntimeOptions { env?; prepare?(intent, context) => Promise<OrchestratorRun>; execution?: ExecutionService }`. The `prepare` and `execution` overrides exist for tests.

**`readHostIdentity(env = process.env): HostIdentity | { missing: string }`**

- Each value is trimmed, and an empty value counts as unset.
- It requires `MCP_HOST_USER_ID` and `MCP_HOST_SESSION_ID`. If either is missing it returns `{missing: "MCP_HOST_USER_ID and MCP_HOST_SESSION_ID are not set"}`. If either is longer than 1024 chars it returns `{missing: "... is too long"}`.
- `context = Object.freeze({ userId, sessionId, walletId: MCP_HOST_WALLET_ID ?? userId, source: MCP_HOST_SOURCE ?? "USER" })`.
- If `MCP_HOST_ACCOUNT_ADDRESS` is set, it runs `ExecutionAccountSchema.safeParse({ type: MCP_HOST_ACCOUNT_TYPE ?? "eoa", address })`. An invalid result gives `{missing: "MCP_HOST_ACCOUNT_ADDRESS or MCP_HOST_ACCOUNT_TYPE is invalid"}`.

**`resolveCallIdentity(fallback: HostIdentity | undefined): HostIdentity`**

1. `host = currentCallHost()`. If it is set:
   - `walletId = host.walletAddress?.toLowerCase() ?? host.userId`
   - `context = freeze({ userId: host.userId, sessionId: host.chatSessionId, walletId, source: "USER" })`
   - `account = { type: "eoa", address: walletAddress.toLowerCase() }` (via `ExecutionAccountSchema.parse`) when `walletAddress` is present, otherwise no account.
2. Otherwise it returns `fallback` (from MCP_HOST_*) if that is defined.
3. Otherwise it throws `ToolError("INTERNAL_ERROR", "No signed-in user for this call.")` with cause `no host in _meta and no MCP_HOST_* identity`.

The identity is never taken from tool arguments.

**`configureHostRuntimes(options = {}): HostRuntime`** never throws.

1. `fallback = readHostIdentity(env)`, or `undefined` if anything is missing.
2. Always configures **reference_calculator**: `configureReferenceCalculatorRuntime({ gate: lazyCalculatorGate(), getHostScope: () => fallback ? {userId, chatSessionId: sessionId} : undefined })`.
3. `config = loadConfig(env)`. On a throw it returns `{ enabled: false, reason: "invalid configuration: <ConfigError message | 'configuration could not be loaded'>", fallbackIdentity: false, close: () => calculatorGate.close() }`. The five transaction tools then stay unconfigured and answer `INTERNAL_ERROR "<tool> is not configured on this server."`. The read-only tools keep working.
4. `setConfig(config)`. `logger = createLogger(config.log, { service: "mcp", fd: 2 })`, then `setLogger(logger)`.
5. `execution = options.execution ?? createExecutionService({ store: executionTicketStore, verifier: createConfiguredExecutionVerifier(config.execution), logger })`.
6. `prepare = options.prepare ?? lazyOrchestrator(config, logger, env).prepare`.
7. `getContext = () => resolveCallIdentity(fallback).context`. `getAccount = () => resolveCallIdentity(fallback).account`. Both are evaluated on every call, inside the defineTool host scope.
8. Configures the following:
   - `propose_transaction`: `createProposeTransactionRuntime({ orchestrator:{prepare}, getContext, getAccount, ticketTtlMs: config.execution.ticketTtlMs, execution })`.
   - `simulate_transaction`: `createSimulateTransactionRuntime({ orchestrator, getContext, getAccount })`.
   - `simulation_result`: `{ getContext, get: getSimulationResult, list: listSimulationResultsForUser, hasTicket: (id, ctx) => execution.getTicket(id, ctx).ok }`.
   - `execution_status` and `execution_transactions`: `{ service: execution, getContext }`.
9. Returns `{ enabled: true, fallbackIdentity: fallback !== undefined, close }`. `close` is idempotent and runs `lazy?.close()` (the simulator sessions), then `calculatorGate.close()`, then `closeDatabase()`, each step in a `finally` chain.

Enable/disable conditions: the runtimes are enabled exactly when `loadConfig(env)` succeeds. MCP_HOST_* does **not** decide enablement. It only provides a fallback identity. Even when the runtimes are enabled, `prepare` fails at first use if the simulator is not configured (see below). `resolve` is **not** configured here (see §9).

**`lazyCalculatorGate(): Pick<ReferenceGate,"resolveArgs"> & { close(): void }`** (internal)

- On the first `resolveArgs(args, scope)` it builds `config = getConfig()`, a logger with fd 2, `container = createVaultContainer(config, logger)` (vault opened writable), and `gate = createReferenceGate({ vault: container.vault, resolver: createVaultResolver(container.vault, null) })` (no ENS client). After that it delegates to `gate.resolveArgs`.
- A failure while building propagates as a throw. The calculator maps that to `REFERENCE_LOOKUP_FAILED`.
- `close()` closes the container and clears the cached gate.

**`lazyOrchestrator(config, logger, env)`** (internal) returns `{ prepare, close }`. `build()` runs once, on the first `prepare`:

- If `!config.simulator.enabled` or `forkUrl` or `chainId` is undefined, it throws `ToolError("INTERNAL_ERROR", "Transaction checks are not available on this server.")` with cause `SIMULATOR_ENABLED, SIMULATOR_FORK_URL and SIMULATOR_CHAIN_ID must be set`. `built` stays unset, so later calls retry the build.
- `loadPolicyConfiguration({ userConfigurables: MCP_POLICY_FILE || "config/user-configurables.json", phoneBook: MCP_PHONE_BOOK_FILE || "config/phone-book.json" })`. A throw becomes the same INTERNAL_ERROR, with the original error as cause.
- `getDb()` opens and migrates the app DB.
- `sessions = new ForkSessionPool(() => startSessionRuntime({...config.simulator, forkUrl, chainId}), { maxSessions, acquireTimeoutMs: sessionWaitMs, stepTimeoutMs: timeoutMs, sessionTimeoutMs, maxStartFailures: max(1, maxRestarts), startFailureWindowMs: restartWindowMs, onEvent → log.debug })`.
- Registers `process.once("exit")`, which SIGKILLs every `sessions.pids()` (errors ignored).
- `normalizeSteps(intent)`: for each step whose `value` is a string containing `"."`, it replaces the value with `parseEther(value).toString()` (keeping the original if parsing fails). Other fields are unchanged.
- `createOrchestrator({...})` is given these dependencies:
  - `resolver.materializeExecutionIntent = intent => parseExecutionIntent(normalizeSteps(intent))`. This is a pass-through dev stand-in: steps must already hold real addresses and wei.
  - `accessLayer.checkStep = async () => ({ allowed: true })`.
  - `policyEngine = createPolicyEngineAdapter({...policy, onDecision })`. `onDecision` logs `{stage, stepIndex}` at info level on a deny (codes only).
  - `simulator: sessions`.
  - `approvalManager.requestApproval` and `walletExecutionAdapter.execute` both throw `"<what> is not available to MCP tools; they only call prepare()"`.
  - `logger`.
- `close()` runs `await built?.sessions.close()`.

### 4.6 utils/errors.ts

Documented in §7 (error model). Functions:

| Function | Signature | Behaviour |
|---|---|---|
| `ToolError` (class) | `new ToolError(code: ErrorCode, message, { hint?, details?, cause? })` | `name="ToolError"`. `cause` is passed to `Error` (logged, never sent). `toPayload()` fills `category`, `retryable` and the default `hint` from `ERROR_CATALOG`, and includes `details` only when it is non-empty. |
| `invalidInput(error: ZodError, message="Invalid arguments.")` | → `ToolError` | `INVALID_INPUT`, with one detail per issue `{ field?: path.join("."), issue: issue.message }` |
| `cancelled(cause?)` | → `ToolError` | `CANCELLED`, "The call was cancelled." |
| `throwIfAborted(signal?)` | void | throws `cancelled(signal.reason)` if aborted |
| `withTimeout(signal?, ms)` | → `AbortSignal` | `AbortSignal.any([signal, AbortSignal.timeout(ms)])`, or the timeout alone. A timeout aborts with a `DOMException` named `TimeoutError`. |
| `abortable(promise, signal?)` | → `Promise<T>` | Races the promise against abort and rejects with CANCELLED. Used for non-abortable work such as viem reads. If the signal is already aborted, it attaches a no-op catch to the promise. |
| `toToolError(e)` | → `ToolError` | A `ToolError` passes through. `Error` named `AbortError` becomes CANCELLED. `ZodError` becomes `invalidInput`. Anything else becomes `INTERNAL_ERROR "Internal tool failure."`. |

### 4.7 Tool catalogue (mcp_tools/*)

Notation: "req" = required, "opt" = optional. Every tool goes through `defineTool`, so each can also return `CANCELLED`, and each returns `INTERNAL_ERROR` when `_meta` is malformed. "Host identity" says whether the tool acts for a specific user.

#### 4.7.1 `build_txn` ([build_txn.ts](../../core/src/mcp/mcp_tools/build_txn.ts))

- **usesDb**: true. **Host identity**: no. **Signal**: ignored by the handler.
- **Schema `BuildTxnSchema`**:

| field | type | req | constraints |
|---|---|---|---|
| `to` | string | req | trimmed, min 1 ("'to' must be a non-empty recipient reference or 0x address.") |
| `value` | string | req | `/^\d+(\.\d{1,18})?$/` (ETH decimal, ≤18 decimals) |

- **Output** `TxnObject`: `{ "to": "0x…", "value": "0x<hex wei>" }`.
- **Flow** (`buildTxn(input)`):
  1. `safeParse`.
  2. If `to` matches `/^0x[a-fA-F0-9]{40}$/` it is used as is. Otherwise `resolveReference(to)` (internal) calls `getContractAddress(to)` ([tools/contract_reference.ts](../../core/src/tools/contract_reference.ts); lowercases the name, `SELECT address FROM contract_references WHERE name=?`).
  3. `ethToWei(value)` (internal; BigInt, no floats: `whole*10^18 + frac.padEnd(18,"0")`).
  4. Zero wei is rejected.
- **Errors**:
  - `INVALID_INPUT`: schema failure, or value equal to 0.
  - `REFERENCE_LOOKUP_FAILED`: the DB threw.
  - `REFERENCE_NOT_FOUND`: no row.
  - `REFERENCE_DATA_INVALID`: the stored value is not an address.

#### 4.7.2 `build_smart_txn` ([build_smart_txn.ts](../../core/src/mcp/mcp_tools/build_smart_txn.ts))

- **usesDb**: true. **Host identity**: no. **Signal**: ignored.
- **Schema `BuildSmartTxnSchema`**:

| field | type | req | constraints |
|---|---|---|---|
| `to` | string | req | trimmed, min 1 |
| `value` | string \| null | req (nullable) | same regex as build_txn |
| `function_name` | string | req | min 1 |
| `input_types` | string[] | req | — |
| `output_types` | string[] \| null | req (nullable) | — |
| `parameters` | string[] | req | — |

- **Output** `SmartTxnObject`: `{ to, data: "0x…", value: "0x<hex wei>" }`. A null or empty value gives `"0x0"`. A zero value is allowed.
- **Flow**:
  1. Resolve `to` exactly as build_txn does.
  2. `input_types.length` must equal `parameters.length`.
  3. Signature is `function <name>(<types>)[ returns (<outputs>)]`, parsed with `parseAbi`.
  4. `coerce(type, raw)` (internal): a type ending in `]` is parsed with `JSON.parse` into an array and coerced recursively (non-string items are re-stringified). `uint*`/`int*` must match `/^-?\d+$/` and become a BigInt. `bool` must be `"true"`/`"false"`. Any other type is passed through as a string.
  5. `encodeFunctionData`.
- **Errors**:
  - `INVALID_INPUT`: schema failure, or a count mismatch.
  - `REFERENCE_*`: as build_txn.
  - `INVALID_FUNCTION_SIGNATURE`: `parseAbi` threw.
  - `ENCODING_FAILED`: coercion or encoding threw.

#### 4.7.3 `get_sol_code` ([get_sol_code.ts](../../core/src/mcp/mcp_tools/get_sol_code.ts))

- **usesDb**: true. **Host identity**: no. **Signal**: honoured. Fetches use `withTimeout(signal, HTTP_TIMEOUT_MS)`.
- **Schema `GetSolCodeSchema`**:

| field | type | req | constraints |
|---|---|---|---|
| `contract_address` | string | req | trimmed, min 1; 0x address or registered reference |
| `function_name` | string | opt | trimmed, `^[A-Za-z_$][A-Za-z0-9_$]*$` |
| `chain_id` | int | opt | positive; handler default `1` |

- **Output**: a plain-text string (not JSON). Each file is prefixed `// ===== <label>: <path> =====`, where label is `implementation 0x…` or `contract 0x…`. For a proxy, notes are prepended as `// NOTE: …` lines. When `function_name` is set, the output holds only the matching definitions, overloads included, across all files.
- **Internal functions**:
  - `resolveReference`: same as build_txn.
  - `maskNonCode(src)`: replaces comments and string literals with spaces at the same length.
  - `extractFunctions(source, name)`: regex `\bfunction\s+name\s*\(` over the masked text. It skips the parameter list by counting parentheses, then takes the body by counting braces. A `;` before any `{` returns a body-less declaration.
  - `parseSources(raw)`: handles `{{…}}`-wrapped JSON, JSON (`json.sources ?? json` → `path → content`), or plain source (`Contract.sol`).
  - `fetchSource(address, chainId, signal)`: GET `https://api.etherscan.io/v2/api?chainid&module=contract&action=getsourcecode&address&apikey=$ETHERSCAN_API_KEY`. It reports a proxy implementation when `Proxy==="1"`, `Implementation` is a valid address, and that address differs from `address`.
- `getSolCode(input, ctx)` fetches the main contract. For a proxy it also fetches the implementation (one level only) and lists it first. If the implementation fetch fails with a `ToolError` other than INTERNAL_ERROR or CANCELLED, it falls back to the proxy source with a note.
- **Errors**:
  - `INVALID_INPUT`: schema failure.
  - `REFERENCE_LOOKUP_FAILED`, `REFERENCE_NOT_FOUND`, `REFERENCE_DATA_INVALID`: reference resolution.
  - `INTERNAL_ERROR`: no `ETHERSCAN_API_KEY`, or Etherscan says "api key".
  - `TIMEOUT`, `UPSTREAM_ERROR`: network failure, HTTP error, non-JSON response, Etherscan error, or a parse failure.
  - `RATE_LIMITED`: HTTP 429 or "rate limit".
  - `CONTRACT_NOT_VERIFIED`: empty `SourceCode`.
  - `FUNCTION_NOT_FOUND`.
  - `CANCELLED`.

#### 4.7.4 `resolve` ([resolve.ts](../../core/src/mcp/mcp_tools/resolve.ts))

- **usesDb**: true. **Host identity**: yes, through the injected `runtime.getContext()` (a `ResolveContext {userId, sessionId, source}`). It does not read `currentCallHost()`.
- **Schema `ResolveMcpSchema`** (`.strict()`):

| field | type | req | constraints |
|---|---|---|---|
| `placeholder` | string | req | 1–128 chars |
| `tag` | enum | req | `ethereum_name`, `contact_name`, `phone_number`, `email_id`, `public_address`, `transaction_hash`, `number` (from resolve_tool `Category`) |

- **Types**:
  - `ResolveCaller { call(argumentsValue, contextValue): Promise<ResolveResponse> }`
  - `ResolveMcpRuntime { resolver: ResolveCaller; getContext(): ResolveContext | Promise<…> }`
- **Functions**:
  - `configureResolveMcpRuntime(rt)` sets the module-level `runtime`.
  - `resetResolveMcpRuntimeForTests()` clears it.
  - `resolveMcp(input, ctx)`: parse; if there is no runtime it throws INTERNAL_ERROR ("Resolve tool is not configured on this server."); `getContext()`; `throwIfAborted(ctx.signal)` (the last point to stop); `runtime.resolver.call({placeholder, tag}, context)`.
- **Output** `ResolveResponse`: `{ requestId, status: "SUCCESS"|"UNRESOLVED"|"ERROR", placeholder, tag, resolvedPlaceholder (e.g. "<Resolved1>"), resolver, unresolvedReason, warnings[], errorCode }`.
- **Errors**:
  - `INVALID_INPUT`.
  - `INTERNAL_ERROR`: not configured. This is always the case in the production server, see §9.
  - `CANCELLED`.
  - Anything else the resolver throws goes through `toToolError`.

#### 4.7.5 `fiat_fetch` ([fiat_fetch.ts](../../core/src/mcp/mcp_tools/fiat_fetch.ts))

- **usesDb**: false. **Host identity**: no. **Signal**: passed through.
- **Schema `FiatFetchSchema`**: `base_asset: string` (req, no length constraint), `target_asset: string` (req).
- **Call**: `fetchExchangeRate(base_asset, target_asset, undefined, ctx.signal)` in [tools/fiat_exchange_rate.ts](../../core/src/tools/fiat_exchange_rate.ts). The API key comes from env `FIAT_FETCH`.
- **Output**: a multi-line text block (`LIVE EXCHANGE RATE (<mode>) … Exchange Rate: … Raw Float: …`), not JSON.
- **Errors** (raised by the callee): `INVALID_INPUT`, `INTERNAL_ERROR` (no key or bad credentials), `TIMEOUT`, `EXCHANGE_RATE_UPSTREAM_FAILED`, `UPSTREAM_RATE_LIMITED`, `ASSET_NOT_FOUND`, `RATE_UNAVAILABLE`, `CANCELLED`.

#### 4.7.6 `reference_calculator` ([reference_calculator.ts](../../core/src/mcp/mcp_tools/reference_calculator.ts))

- **usesDb**: true. **Host identity**: yes, a chat scope. `currentCallHost()` gives `{userId, chatSessionId}`; otherwise `runtime.getHostScope()` (MCP_HOST_USER_ID/SESSION_ID); otherwise INTERNAL_ERROR.
- **Schema `ReferenceCalculatorSchema`**: `expression: string` (req; the description says references only and raw numbers are not allowed).
- **Output** `CalculationResult`: `{ "reference": "<Placeholder_NumberN>", "expression": "<input>" }`. The numeric value is never returned. N comes from the vault's USER number counter for the chat (`VaultRepository.reserveIndex`), the same counter the firewall allocates from, so a result name never collides with a firewall placeholder.
- **Types**: `ReferenceCalculatorRuntime { gate: Pick<ReferenceGate,"resolveArgs">; getHostScope?(): ChatScope | undefined }`.
- **Functions**:
  - `configureReferenceCalculatorRuntime(rt)` and `resetReferenceCalculatorRuntimeForTests()`.
  - `parseVaultNumber(raw): number | null` (exported). It trims, then requires `NUMERIC = /^-?(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/`. Commas are removed and the result must be finite. So `"1,000"` gives 1000, while `"1,00"` and `"10,5"` give null.
  - `notFound(ref, hint)` (internal) builds REFERENCE_NOT_FOUND with detail `{field:"expression"}`.
  - `NOT_FOUND_CODES = {"REFERENCE_NOT_RESOLVED","REFERENCE_NOT_FOUND"}` are the gate codes treated as "no such number in this chat".
  - `fetchPlaceholder(rt, scope, ref)` (internal) calls `gate.resolveArgs({ value: ref }, scope)`:
    - throw → `REFERENCE_LOOKUP_FAILED`
    - `!ok` with a not-found code → `REFERENCE_NOT_FOUND`
    - other `!ok` → `REFERENCE_LOOKUP_FAILED`
    - value missing, or unchanged (`=== ref`) → `REFERENCE_LOOKUP_FAILED`
    - `parseVaultNumber` returns null → `REFERENCE_DATA_INVALID`
  - `findCalcResult(scope, name)` (exported; also used by the reference gate) runs `SELECT value FROM calculator_references WHERE name=? AND user_id=? AND session_id=?` and returns the value or undefined. `fetch` checks it first, then sends a `<Placeholder_NumberN>` to the gate; anything else gives REFERENCE_NOT_FOUND.
  - `createDb(rt, scope, signal): DatabaseClient` (internal):
    - `fetch`: routes on `isFirewallPlaceholder(ref)`.
    - `save`: calls `throwIfAborted(signal)`, reserves the name with the runtime's `reserveNumberName(scope)` (host_runtime: `vault.reserveIndex({userId, sessionId, source:'USER'}, 'number')`), calls `throwIfAborted(signal)` again and then runs `INSERT INTO calculator_references (name,value,created_at,user_id,session_id)`. An index reserved but not stored is only a gap in the numbering. Names are unique per (user, chat): migration 26 `calculator_references_unique_per_chat` replaced the global `name` primary key with `UNIQUE (user_id, session_id, name)`.
  - `referenceCalculator(args, ctx)`: checks the runtime, then the scope, then calls `processReferenceExpression(expression, createDb(...))` ([tools/calculator_relational.ts](../../core/src/tools/calculator_relational.ts)). The callee rejects raw numbers and bad syntax before any lookup, fetches references in parallel, evaluates `+ - * / ^` and `> >= < <= == !=` (comparisons give 1 or 0), and saves.
- **Errors**:
  - `INTERNAL_ERROR`: no runtime, or no scope.
  - `INVALID_INPUT`: raw number, malformed placeholder, empty expression, bad character, or overflow.
  - `REFERENCE_NOT_FOUND`, `REFERENCE_LOOKUP_FAILED`, `REFERENCE_DATA_INVALID`.
  - `RESULT_SAVE_FAILED`: a non-ToolError insert failure.
  - `CANCELLED`.

#### 4.7.7 `get_abi` ([get_abi.ts](../../core/src/mcp/mcp_tools/get_abi.ts))

- **usesDb**: false. **Host identity**: no. **Signal**: passed through.
- **Schema `GetAbiSchema`**:

| field | type | req | constraints |
|---|---|---|---|
| `contract_address` | string | req | trimmed (address format is checked by the callee) |
| `tag` | `0 \| 1` literal | req | 1 = view/pure, 0 = state-changing |
| `chain_id` | int | opt | positive; callee default 1 |

- **Call**: `extractContractAbi(contract_address, tag, { chainId?, signal? })` in [tools/get_abi_fetch_standalone.ts](../../core/src/tools/get_abi_fetch_standalone.ts). The key comes from env `ABI_FETCH`. It resolves EIP-1967 proxies.
- **Output**: a JSON array of `ParsedFunction { name, type:"function", stateMutability, access_type:"read"|"write", description, inputs[], outputs[] }`. Each param is `{name, type, internalType, components?}`.
- **Errors** (callee): `INVALID_INPUT` (bad tag, non-0x address, or chain), `INTERNAL_ERROR` (no key, key rejected, or non-array ABI), `TIMEOUT`, `UPSTREAM_ERROR`, `RATE_LIMITED`, `CONTRACT_NOT_VERIFIED`, `CANCELLED`.

#### 4.7.8 `read_chain` ([read_chain.ts](../../core/src/mcp/mcp_tools/read_chain.ts) → [read-chain-tool.ts](../../core/src/tools/read_chain_tool/src/mcp/read-chain-tool.ts))

- **usesDb**: false. **Host identity**: no. **Signal**: through `abortable(...)`. CANCELLED is returned at once while the viem RPC call finishes in the background.
- **Description**: `READ_CHAIN_DESCRIPTION` (long, per-operation).
- **Schema `ReadChainSchema`** (non-strict object over `ReadChainInputShape`). The field types come from the reader schemas documented in [tools.md](tools.md):

| field | req | used by |
|---|---|---|
| `operation` | req | enum `contract_read`, `account_read`, `transaction_read`, `block_read`, `event_logs`, `storage_read` |
| `chain_id` | req | int, positive (RPC from env `RPC_URL_<chainId>`, per the callee) |
| `contract_address` | opt | contract_read, event_logs, storage_read |
| `block_reference` | opt | contract_read, account_read, storage_read |
| `action` | opt | contract_read (`read_function`/`get_bytecode`), storage_read (`raw_slot`/`mapping_slot`/`nested_mapping_slot`/`account_proof`) |
| `include` | opt | account_read (balance/nonce/code/code_classification), transaction_read (transaction/receipt/confirmations) |
| `abi`, `function_name`, `args` | opt | contract_read |
| `address` | opt | account_read |
| `transaction_hash` | opt | transaction_read |
| `block_identifier`, `include_transactions` | opt | block_read |
| `from_block`, `to_block`, `topics`, `max_logs` | opt | event_logs |
| `slot`, `mapping_base_slot`, `mapping_keys` | opt | storage_read |

- Fields that the chosen operation does not use are rejected with `INVALID_INPUT`.
- **Output**: `{ operation, chain_id, data, provenance? }`.
- **Errors**: `INVALID_INPUT`, `REFERENCE_NOT_FOUND` (transaction or block not found), `UPSTREAM_ERROR`, `RATE_LIMITED`, `TIMEOUT`, `INTERNAL_ERROR`, `CANCELLED`.

#### 4.7.9 `extract` ([extract.ts](../../core/src/mcp/mcp_tools/extract.ts))

- **usesDb**: false. **Host identity**: no. **Signal**: passed through. Aborting tears down the crawler.
- **Schema `ExtractSchema`**:

| field | type | req | constraints |
|---|---|---|---|
| `urls` | string[] | req | each trimmed min 1; array 1–5 |
| `max_pages` | int | opt | 1–10; callee default 3 |

- **Call**: `extractContent(urls, { maxPages?, signal? })` in [tools/extract/extract.ts](../../core/src/tools/extract/extract.ts) (Crawlee/Playwright, 60 s total).
- **Output**: a JSON array of `ExtractedPage`. The description gives `{ url, sourceType, title, content, truncated }`, with content capped at 10,000 chars.
- **Errors**: `INVALID_INPUT`, `INTERNAL_ERROR` (crawler not configured), `UPSTREAM_ERROR`, `TIMEOUT`, `CANCELLED`.

#### 4.7.10 `propose_transaction` ([propose_transaction.ts](../../core/src/mcp/mcp_tools/propose_transaction.ts))

- **usesDb**: false (although it writes `orchestrator_runs` and `execution_tickets`). **Host identity**: required, through `runtime.getContext()` / `getAccount()`, which are `resolveCallIdentity` in production.
- **Constants**:
  - `RUN_CANCELLED_REASON = "run_cancelled"`.
  - `STEP_KINDS` is derived from `ExecutionStepSchema.options`. It is currently `native_transfer` and `erc20_transfer`.
  - `ACCOUNT_TYPES` is derived from `ExecutionAccountSchema.shape.type.options`: `eoa`, `simple`, `kernel`.
  - `Value = z.string().trim().min(1).max(256)`.
- **Schema `ProposeTransactionSchema`** (`.strict()`, nested objects strict):

| field | type | req | constraints |
|---|---|---|---|
| `chainId` | int | req | positive, safe integer |
| `account` | object | opt | `{ type: enum ACCOUNT_TYPES, address: Value }`. Ignored when the host knows the wallet. |
| `steps` | array | req | 1–10 items of `ProposedStep` |
| `steps[].kind` | enum STEP_KINDS | req | — |
| `steps[].to` | Value | req | 0x address or `<ResolvedN>` |
| `steps[].value` | Value | req | "Wei as a decimal string … or a reference" (a string containing "." is converted with `parseEther`, see §9) |
| `steps[].data` | string | opt | trimmed, ≤20,000 chars; defaults to `"0x"` |
| `steps[].gas`, `steps[].nonce` | Value | opt | — |
| `steps[].fees` | object | opt | `{ maxFeePerGas: Value, maxPriorityFeePerGas: Value }` strict |

- **Runtime interface `ProposeTransactionRuntime`**: `orchestrator.prepare(intent, context)`, `getContext()`, `getAccount?()`, `record({run, raw, context})` (must store both or throw), `newRequestId?()`, `cancelTicket?(ticketId, context)` (must throw if the ticket could not be voided).
- **Functions**:
  - `configureProposeTransactionRuntime(rt)` and `resetProposeTransactionRuntimeForTests()`.
  - `createProposeTransactionRuntime({ orchestrator, getContext, getAccount?, ticketTtlMs, newRequestId?, execution? })`:
    - `record` calls `recordPreparedRun({ run, raw, context, ttlMs })` (execution module; stores `orchestrator_runs` plus the `execution_tickets` row for `awaiting_signature`, in one transaction).
    - When `execution` is given, `cancelTicket` calls `execution.reject(ticketId, { reasonCode: "run_cancelled" }, context)` and throws if the response is `!ok`.
  - `buildProposedIntent(input, host)` (exported, shared with simulate) returns `{ version:"1", requestId: host.newRequestId?.() ?? "req-"+randomUUID(), chainId, account: (await host.getAccount?.()) ?? input.account, steps }`. Each step gets `value` converted with `parseEther` if it contains `"."` (kept as is on failure) and `data ?? "0x"`. With no account at all it throws `INVALID_INPUT "No account to send from."` with detail `{field:"account"}` and the hint "Ask the user which of their accounts to use … Do not guess an address."
  - `proposeTransaction(input, ctx)`:
    1. Parse, then check the runtime (INTERNAL_ERROR if it is missing).
    2. `context = await getContext()`, then `intent = await buildProposedIntent(...)`.
    3. `run = await orchestrator.prepare(intent, context)`.
    4. `throwIfAborted(ctx.signal)`: a stop during the checks saves nothing.
    5. `record(...)`. Any throw becomes `RUN_NOT_SAVED`.
    6. If the signal is now aborted and `run.result.status === "awaiting_signature"`: `cancelTicket?.(ticketId, context)`. A failure logs `{event:"cancelled_ticket_not_voided"}`. Then it throws CANCELLED.
    7. Returns `run.result`.
- **Output**: `OrchestratorResult` (orchestrator module), as is. The statuses are `access_denied`, `pre_policy_denied`, `simulation_failed`, `integrity_failed`, `post_policy_denied`, `awaiting_signature` (with `ticketId`, `stepCount`, `droppedSteps[{stepIndex, reasonCode}]`, `simulation` digest) and others. It never contains addresses or amounts.
- **Errors**:
  - `INVALID_INPUT`: schema, extra keys when called directly, or no account.
  - `INTERNAL_ERROR`: not configured, no caller, simulator or policy unavailable, or any non-ToolError thrown by `prepare`.
  - `RUN_NOT_SAVED`.
  - `CANCELLED`.

#### 4.7.11 `execution_status` ([execution_status.ts](../../core/src/mcp/mcp_tools/execution_status.ts))

- **usesDb**: false. **Host identity**: required (only the owner's tickets are visible).
- **Schema** (strict): `ticketId: string`, trimmed, 1–128, req.
- **Runtime** `ExecutionStatusRuntime { service: Pick<ExecutionService,"getTicket">; getContext() }`. Configured with `configureExecutionStatusRuntime` and reset with `resetExecutionStatusRuntimeForTests`.
- **Flow**: `service.getTicket(ticketId, await getContext())`. If the result is `!ok` it throws `TICKET_NOT_FOUND` (an unknown ticket and another user's ticket give the same answer). Otherwise it returns `toExecutionStatus(ticket)`.
- **Output** `ExecutionStatus`: `{ ticketId, status, stepCount, executedSteps, reasonCode: string|null }` (the reason code passes through `safeReasonCode`). Statuses listed in the description: awaiting_approval, approved, executing, succeeded, failed, rejected, expired.
- **Errors**: `INVALID_INPUT`, `INTERNAL_ERROR`, `TICKET_NOT_FOUND`.

#### 4.7.12 `simulate_transaction` ([simulate_transaction.ts](../../core/src/mcp/mcp_tools/simulate_transaction.ts))

- **usesDb**: false (it writes `simulation_results`). **Host identity**: required.
- **Schema**: `SimulateTransactionSchema = ProposeTransactionSchema` (identical).
- **Runtime** `SimulateTransactionRuntime { orchestrator, getContext, getAccount?, save({run, raw, context}) → simulationId, newRequestId? }`.
- **Functions**:
  - `configureSimulateTransactionRuntime` and `resetSimulateTransactionRuntimeForTests`.
  - `createSimulateTransactionRuntime({orchestrator, getContext, getAccount?, newRequestId?})`: `save` calls `saveSimulationResult({run, raw, context})` (alias of `saveOrchestratorRun`).
  - `toSimulationView(result, simulationId)` (exported): `awaiting_signature` becomes `{ status:"simulation_passed", simulationId, requestId, stepCount, droppedSteps, simulation }`, with no `ticketId` and no `stage`. Any other status is returned as `{...result, simulationId}`.
  - `simulateTransaction(input, ctx)`: parse → runtime check → context → `buildProposedIntent` → `prepare` → `throwIfAborted` → `save` (a throw gives `RUN_NOT_SAVED`) → `toSimulationView`.
- No execution ticket is ever created.
- **Errors**: `INVALID_INPUT`, `INTERNAL_ERROR`, `RUN_NOT_SAVED`, `CANCELLED`.

#### 4.7.13 `simulation_result` ([simulation_result.ts](../../core/src/mcp/mcp_tools/simulation_result.ts))

- **usesDb**: false. **Host identity**: required.
- **Schema** (strict):

| field | type | req | constraints |
|---|---|---|---|
| `simulationId` | string | opt | trimmed, 1–128 (a simulationId or a ticketId) |
| `limit` | int | opt | 1–10 (`MAX_LIST`), default 5; used only when `simulationId` is omitted |

- **Types**:
  - `SimulationKind = "dry_run" | "proposal"`.
  - `SimulationResultView`: `OrchestratorResult & {simulationId, kind:"proposal", createdAt}`, or `SimulateTransactionResult & {kind:"dry_run", createdAt}`.
  - `SimulationListItem {simulationId, kind, status, createdAt}`.
  - `SimulationResultRuntime { getContext; get(id); list(userId, limit); hasTicket(id, context) }`.
- **Functions**:
  - `configureSimulationResultRuntime` and `resetSimulationResultRuntimeForTests`.
  - `simulationResult(input)`:
    - Without an id: `{ simulations: list(userId, limit ?? 5).slice(0,10).map(...) }`.
    - With an id: `get(id)`. A missing record, or `record.userId !== context.userId`, throws `SIMULATION_NOT_FOUND`. Otherwise it returns `toView(record, hasTicket(id, context))`.
  - `toView(record, proposed)` (internal): `createdAt` is an ISO string. If a ticket exists the record result is returned as is with `kind:"proposal"`; otherwise `toSimulationView(...)` with `kind:"dry_run"`. A proposal that a check stopped has no ticket, so it shows as `dry_run`.
- **Errors**: `INVALID_INPUT`, `INTERNAL_ERROR`, `SIMULATION_NOT_FOUND`.

#### 4.7.14 `execution_transactions` ([execution_transactions.ts](../../core/src/mcp/mcp_tools/execution_transactions.ts))

- **usesDb**: false. **Host identity**: required.
- **Schema** (strict): `ticketId: string`, trimmed, 1–128, req.
- **Types**:
  - `TransactionState = "not_sent"|"submitted"|"confirmed"|"reverted"|"mismatch"|"unknown"`.
  - `ExecutionTransactionView {stepIndex, status, reasonCode}`.
  - `ExecutionTransactionsResult = ExecutionStatus & { transactions[] }`.
  - `ExecutionTransactionsRuntime {service, getContext}`.
- **Constants**: `KNOWN = {submitted, confirmed, reverted, mismatch}`, `MAX_STEPS = 10`.
- **Flow**:
  1. `getTicket` (`!ok` gives `TICKET_NOT_FOUND`).
  2. `byStep = Map(stepIndex → step)` built from `response.steps`.
  3. For `stepIndex` from 1 to `clamp(ticket.stepCount, 0, 10)`: a missing step is `not_sent`; a step with a known status keeps that status; anything else is `unknown`. `reasonCode` is passed through `safeReasonCode`, or null.
  4. Returns `{...toExecutionStatus(ticket), transactions}`. Hashes, gas, nonces and balances are never included.
- **Errors**: `INVALID_INPUT`, `INTERNAL_ERROR`, `TICKET_NOT_FOUND`.

### 4.8 scripts/check-mcp.ts

`npm run mcp:check` (`node --env-file-if-exists=.env --import tsx scripts/check-mcp.ts`) is an end-to-end smoke test.

- It spawns the server with `StdioClientTransport({ command: process.execPath, args: ['--env-file-if-exists=.env','--import','tsx','src/mcp/server.ts'], env: {...process.env, MCP_HOST_USER_ID ||= 'mcp_check', MCP_HOST_SESSION_ID ||= 'mcp_check'}, stderr: 'ignore' })`.
- `call(group, name, args, expect)` (internal) maps each result to a code:
  - `OK` for a success.
  - The `error.code` from the JSON envelope for a tool error.
  - `INVALID_INPUT` when the text starts with `MCP error -32602`, which is an SDK schema rejection.
  - `PROTOCOL_ERROR (...)` on a thrown exception.

  It then prints PASS or FAIL.
- The checks run in this order:
  1. Connect.
  2. Tool listing against `EXPECTED_TOOLS`. The list has 11 names and omits `simulate_transaction`, `simulation_result` and `execution_transactions`.
  3. DB reference cases for build_txn, build_smart_txn and get_sol_code (needs `npm run db:seed`).
  4. reference_calculator with vault placeholders (needs `npm run vault:seed-test -- --user mcp_check --session mcp_check`).
  5. Logic-only build_txn.
  6. Network calls: get_abi, get_sol_code, fiat_fetch, read_chain block_read, extract.
- It exits with code 1 if any check failed.

## 5. Protocols & data formats

**Transport.** MCP over stdio: JSON-RPC on stdin/stdout, logs on stderr. The server supports `tools/list` and `tools/call`. Per-call `extra` from the SDK carries `signal` (aborted on `notifications/cancelled` or disconnect), `requestId` and `_meta`.

**Host identity on the wire.** `params._meta["wallet-agent/host"] = { "userId": "...", "chatSessionId": "...", "walletAddress": "0x…" (opt), "turnId": "..." (opt) }`. The model never writes `_meta`.

**Success envelope** (the result is serialized with 2-space indent; a string result is passed as is):

```json
{ "content": [{ "type": "text", "text": "{\n  \"to\": \"0x…\",\n  \"value\": \"0x2386f26fc10000\"\n}" }] }
```

**Error envelope** (from defineTool):

```json
{
  "isError": true,
  "content": [{ "type": "text", "text": "{\n  \"error\": { … }\n}" }],
  "structuredContent": {
    "error": {
      "code": "REFERENCE_NOT_FOUND",
      "message": "\"adobe\" is not a valid 0x address and is not registered as a recipient. No transaction was built.",
      "category": "not_found",
      "retryable": false,
      "hint": "Tell the user this name is not registered and ask them to check the spelling or provide a full 0x address. Do not guess or supply an address yourself.",
      "details": [{ "field": "to", "issue": "not registered" }]
    }
  }
}
```

**SDK-level validation failure.** This is not produced by defineTool. The SDK returns `{ isError: true, content: [{ type: "text", text: "MCP error -32602: Input validation error: Invalid arguments for tool <name>: …" }] }`, with no JSON envelope and no `structuredContent`.

**Env vars read by this module** (handlers that delegate to `tools/**` read further keys, see tools.md):

| Var | Default | Read in | Meaning |
|---|---|---|---|
| `MCP_HOST_USER_ID` | unset | host_runtime `readHostIdentity` | Fallback user id (CLI / Inspector / mcp:check) |
| `MCP_HOST_SESSION_ID` | unset | same | Fallback chat session; required together with the user id |
| `MCP_HOST_WALLET_ID` | = user id | same | Wallet whose policy applies |
| `MCP_HOST_SOURCE` | `USER` | same | Request origin |
| `MCP_HOST_ACCOUNT_ADDRESS` | unset | same | Fallback connected account (beats the model's account) |
| `MCP_HOST_ACCOUNT_TYPE` | `eoa` | same | `eoa` \| `simple` \| `kernel` |
| `MCP_POLICY_FILE` | `config/user-configurables.json` | `lazyOrchestrator` | Policy user configurables |
| `MCP_PHONE_BOOK_FILE` | `config/phone-book.json` | `lazyOrchestrator` | Phone book |
| `ETHERSCAN_API_KEY` | unset | get_sol_code `fetchSource` | Etherscan key; missing gives INTERNAL_ERROR |
| All `loadConfig` keys | see config spec | `configureHostRuntimes` | Notably `SIMULATOR_ENABLED`/`SIMULATOR_FORK_URL`/`SIMULATOR_CHAIN_ID`, `SIMULATOR_MAX_SESSIONS`, `SIMULATOR_SESSION_WAIT_MS`, `SIMULATOR_TIMEOUT_MS`, `SIMULATOR_SESSION_TIMEOUT_MS`, `SIMULATOR_MAX_RESTARTS`, `SIMULATOR_RESTART_WINDOW_MS`, `EXECUTION_TICKET_TTL_MS` (default 900000), `APP_DB_PATH`, `VAULT_DB_PATH`, `LOG_LEVEL`, `HTTP_TIMEOUT_MS` (default 10000; used by get_sol_code via `getConfig().tools.httpTimeoutMs`) |
| Delegated (tools.md) | — | callees | `FIAT_FETCH` (fiat_fetch), `ABI_FETCH` (get_abi), `RPC_URL_<chainId>` / `SEPOLIA_RPC_URL` / `MAINNET_RPC_URL` (read_chain) |

**Process launch by the agent runtime** ([stdio-tool-provider.ts](../../agents/openai-sdk/src/adapters/stdio-tool-provider.ts), [config.ts](../../agents/openai-sdk/src/config.ts)):

- `StdioToolProvider` creates `MCPServerStdio({ name: "wallet-tools", command, args, cwd, cacheToolsList: true, env?, toolFilter })`. The defaults are:
  - `MCP_COMMAND=node`
  - `MCP_ARGS=["--env-file-if-exists=.env","--import","tsx","src/mcp/server.ts"]`
  - `MCP_CWD=../../core`, so the server loads `core/.env` itself.
- `env` holds only the MCP_HOST_* keys that are set in the agent's environment. The SDK merges it over its minimal default environment.
- The CLI (`withHostSession`) fills `MCP_HOST_SESSION_ID` with its own session when only the user id is set.
- The allowlist is `MCP_ALLOWED_TOOLS` (CSV). An empty list refuses to start. The SDK's static filter hides non-allowlisted tools from the model.
- `withHostMeta(server)` sets `toolMetaResolver` to read `{userId, chatSessionId, walletAddress?, turnId?}` from the SDK run context (`TurnHost`) into a private `_meta` key `__wallet_agent_host`. Its `callTool` rewrites `_meta` to only `{"wallet-agent/host": host}`, or `null` when there is no host.
- `withReferenceGate(server, gate)` is used in server mode. It relaxes advertised schemas (drops `pattern`/`format`, allows strings for numbers), resolves placeholders in arguments through core's `ReferenceGate` (except `SELF_RESOLVING_TOOLS = {reference_calculator}`), coerces numeric strings back to numbers, and masks the text output with `gate.maskOutput`.

## 6. Interactions with other modules

**Flow A: chat proposal (`propose_transaction`)**

1. The chat turn in agents/openai-sdk calls the model, and the model emits `propose_transaction {chainId, steps:[{kind, to:"<Resolved1>", value}]}`.
2. `withReferenceGate` resolves `<Resolved1>` to a real address through the core ReferenceGate (scoped to user+chat). `withHostMeta` attaches `_meta["wallet-agent/host"]`.
3. The MCP SDK validates against `z.object(shape)` and calls `ToolDef.run(args, extra)`.
4. defineTool runs `parseCallHost`, then `callHostScope(host, proposeTransaction)`.
5. `getContext()` / `getAccount()` call `resolveCallIdentity`. The `_meta` user becomes `HostContext {userId, sessionId: chatSessionId, walletId: wallet|userId, source:"USER"}`, and the account is the signed-in wallet when known.
6. `buildProposedIntent` produces an `UnresolvedExecutionIntent` with a host request id.
7. `lazyOrchestrator.prepare` (first call builds the policy, DB and `ForkSessionPool`) calls `orchestrator.prepare(intent, context)`. That runs the pass-through resolver and `parseExecutionIntent`, the allow-all access layer, pre-policy, simulation on the fork, post-policy and integrity checks, and ends in an `OrchestratorRun {result, hostOnly}`.
8. `throwIfAborted`. Then `recordPreparedRun`, which writes `orchestrator_runs` plus `execution_tickets` (for `awaiting_signature`, with TTL `EXECUTION_TICKET_TTL_MS`).
9. The result (`awaiting_signature` with `ticketId`, or a deny or failure status) goes back through defineTool's JSON text, then output masking, then the model.
10. The user approves and signs in the app over HTTP to the ExecutionService. No MCP tool can approve, sign, submit or reject (tests assert that no tool name contains those words).

**Flow B: cancellation during a proposal**

1. The client sends `notifications/cancelled` (or disconnects), and the SDK aborts `extra.signal`.
2. If the abort happens before `prepare` resolves, the `throwIfAborted` after `prepare` throws. Nothing is saved, and the result is CANCELLED.
3. If the abort happens during `record`, the record finishes atomically. `cancelTicket` then calls `ExecutionService.reject(ticketId, {reasonCode:"run_cancelled"})`, and CANCELLED is thrown, so the model never sees the ticketId.
4. defineTool's `reportAbort` logs `tool_aborted`. `propose_transaction` has `usesDb=false`, so no `tool_aborts` row is written.

**Flow C: dry run and lookup**

1. `simulate_transaction` follows the same steps 1–7 as Flow A, then `saveSimulationResult`. It returns `simulation_passed` with a `simulationId`.
2. `simulation_result {simulationId}` reads `getSimulationResult(id)` and checks the owner, then `execution.getTicket(id, ctx).ok` sets `kind` (proposal or dry_run).
3. `execution_status` / `execution_transactions {ticketId}` call `ExecutionService.getTicket(ticketId, context)`, then `toExecutionStatus` plus a per-step view.

**Flow D: reference calculator**

1. The model sends `reference_calculator {expression:"<Placeholder_Number1> * <Placeholder_Number4>"}` (`<Placeholder_Number4>` being an earlier result). `withReferenceGate` skips argument resolution for this tool, but `withHostMeta` still sends the caller.
2. Scope is `currentCallHost()`, or the MCP_HOST_* scope.
3. `processReferenceExpression` calls `fetch`. A name saved by the calculator in this chat comes from `calculator_references` (scoped). Any other placeholder goes to `lazyCalculatorGate.resolveArgs({value}, scope)`, which opens the vault and writes `tool_resolutions` audit rows.
4. `save` reserves `<Placeholder_NumberN>` from the vault counter, inserts into `calculator_references` and returns `{reference, expression}`. The agent side masks the output. When a later tool call takes the result as an argument, the reference gate's `calcResults` lookup swaps in the value as a plain decimal via `formatCalcArg` (float noise rounded at 15 significant digits, integers exact, never exponent notation; NaN/Infinity stop the call with REFERENCE_DATA_INVALID; no `tool_resolutions` row); `rehydrate` shows it to the user formatted with `formatCalcValue`.

**Flow E: reference-backed builders**: `build_txn` / `build_smart_txn` / `get_sol_code` with a non-address `to` read `contract_references` through `getContractAddress`. This is a global table, not scoped by user.

## 7. Error model

`ERROR_CATALOG` (utils/errors.ts) maps each code to a category, a retryable flag and a default hint. Tools throw `ToolError(code, message, {hint?, details?, cause?})`. defineTool converts any throw with `toToolError`, or with `cancelled(e)` when the signal is aborted. Only `toPayload()` is sent; `cause` is logged to stderr only.

| Code | Category | Retryable | Raised by (this module / callees) |
|---|---|---|---|
| `RESULT_SAVE_FAILED` | upstream_error | yes | calculator save |
| `ASSET_NOT_FOUND` | not_found | no | fiat_fetch |
| `RATE_UNAVAILABLE` | not_found | no | fiat_fetch |
| `EXCHANGE_RATE_UPSTREAM_FAILED` | upstream_error | yes | fiat_fetch |
| `UPSTREAM_RATE_LIMITED` | rate_limited | yes | fiat_fetch |
| `INVALID_INPUT` | invalid_input | no | all (zod via `invalidInput`), build_* value checks, no account, calculator syntax |
| `INVALID_FUNCTION_SIGNATURE` | invalid_input | no | build_smart_txn |
| `ENCODING_FAILED` | invalid_input | no | build_smart_txn |
| `REFERENCE_NOT_FOUND` | not_found | no | build_*, get_sol_code, calculator, read_chain (tx/block not found) |
| `REFERENCE_LOOKUP_FAILED` | upstream_error | yes | build_*, get_sol_code, calculator |
| `REFERENCE_DATA_INVALID` | internal | no | build_*, get_sol_code, calculator |
| `CONTRACT_NOT_VERIFIED` | not_found | no | get_sol_code, get_abi |
| `FUNCTION_NOT_FOUND` | not_found | no | get_sol_code |
| `UPSTREAM_ERROR` | upstream_error | yes | get_sol_code, get_abi, extract, read_chain |
| `RATE_LIMITED` | rate_limited | yes | get_sol_code, get_abi, read_chain |
| `TIMEOUT` | timeout | yes | get_sol_code, get_abi, fiat_fetch, extract, read_chain |
| `TICKET_NOT_FOUND` | not_found | no | execution_status, execution_transactions |
| `SIMULATION_NOT_FOUND` | not_found | no | simulation_result |
| `RUN_NOT_SAVED` | upstream_error | yes | propose_transaction, simulate_transaction |
| `CANCELLED` | cancelled | no | defineTool (any aborted call), `throwIfAborted`/`abortable` |
| `INTERNAL_ERROR` | internal | no | unconfigured runtime, missing or malformed caller, missing API keys, simulator/policy unavailable, unknown exceptions |

`ErrorCategory` also defines `unauthorized`, `forbidden` and `conflict`, but no catalog code uses them. How errors reach the model: the JSON text in `content[0].text` (and `structuredContent.error`), with `isError: true`. In chat mode the agent wrapper masks the text. When the wrapper's own reference gate fails, it returns `{error:{code, message}}` without a category, hint or `isError` (resolving-mcp-server.ts).

## 8. Tests

| File | Verifies |
|---|---|
| [cancellation.test.ts](../../core/test/mcp/cancellation.test.ts) | `throwIfAborted`/`abortable`/`withTimeout` semantics. defineTool: a pre-cancelled call skips the handler, errors after a cancel become CANCELLED, a late success becomes CANCELLED, and uncancelled calls keep their own codes. The fetch-based tools (get_abi, get_sol_code, fiat_fetch) abort their request; fiat_fetch TIMEOUT comes from `HTTP_TIMEOUT_MS`; read_chain returns CANCELLED at once; extract does not launch a browser when already cancelled; calculator writes no row when cancelled; resolve does not call the resolver when cancelled. Exactly five tools have `usesDb`. `tool_aborts` rows and `tool_aborted` lines are written for DB tools and only logged for read-only tools; a record failure is logged and does not change the result; `recordToolAbort` sanitizes reasons; `listToolAborts` orders and filters. |
| [execution-tools.test.ts](../../core/test/mcp/execution-tools.test.ts) | No tool name contains approve/sign/submit/reject/send/broadcast. The host's context, request id and account win over the model's, and extra args are rejected as INVALID_INPUT. The model's account is used when the host has none, and a missing account gives INVALID_INPUT. A save failure gives RUN_NOT_SAVED with no ticketId or secrets. Unconfigured tools give INTERNAL_ERROR. Real storage: propose → ticket → status → approve in app → status. A denied proposal stores a run but no ticket. Foreign or unknown tickets give TICKET_NOT_FOUND. A stop during the checks saves nothing; a stop while saving rejects the ticket (`run_cancelled`, cannot be approved); without an execution service the ticket stays `awaiting_approval`. |
| [reference-calculator.test.ts](../../core/test/mcp/reference-calculator.test.ts) | Parser results, including relational operators and adjacency (`<P1><<P2>`). Raw numbers and malformed placeholders are rejected before any lookup. `parseVaultNumber` accepts or rejects thousands-separator forms. With a real vault and gate: per-caller evaluation and storage, `tool_resolutions` audit rows, result reuse, result names continuing the shared counter, the gate swapping in a result for another tool, two chats holding the same result name, `1,000` read as 1000, per-chat isolation of placeholders and results, the MCP_HOST_* fallback, `_meta` winning over the fallback, failing closed without a scope or runtime, gate system errors giving REFERENCE_LOOKUP_FAILED, an unchanged gate value being rejected, and a malformed or foreign `_meta` through defineTool giving INTERNAL_ERROR. |
| [resolve.test.ts](../../core/test/mcp/resolve.test.ts) | resolve is registered and `lookupForExecution` is not. The trusted context is injected and only the opaque `<Resolved1>` is returned. A model-supplied `userId` is rejected (strict schema) before the resolver runs. |
| [sim-exec-tools.test.ts](../../core/test/mcp/sim-exec-tools.test.ts) | The new tools are registered and none can approve or sign. Unconfigured tools fail closed. Identity fields in args are rejected. A passing dry run is stored with no ticket or ticketId. A denied dry run carries its simulationId. A save failure gives RUN_NOT_SAVED. simulation_result tells dry runs from proposals and lists them; a foreign id looks like a missing one. execution_transactions rows go from not_sent to submitted with no tx hash leaked; foreign tickets give TICKET_NOT_FOUND. `readHostIdentity` validation. `configureHostRuntimes`: with no caller, calls fail closed; `_meta` user scoping and a malformed host give INTERNAL_ERROR; the `_meta` wallet becomes the account and walletId; with MCP_HOST_* every tool works and the request id is made by the host. |

All tests call `ToolDef.run` or handlers directly, without the SDK transport. `check-mcp.ts` is the only test over real stdio, and it is not run by the test suite.

## 9. Notes & observations

- **`resolve` is never configured in the real server.** `configureResolveMcpRuntime` is called only in tests (`cancellation.test.ts`, `resolve.test.ts`). `host_runtime.ts` does not wire it, so every production `resolve` call returns `INTERNAL_ERROR "Resolve tool is not configured on this server."`. It is still registered, in the agent's default `MCP_ALLOWED_TOOLS`, and in check-mcp's `EXPECTED_TOOLS` (listed only, never called). It also uses its own `getContext` rather than `currentCallHost()`.
- **Strict schemas vs the SDK.** `registerTool` receives `<Schema>.shape`, and the SDK rebuilds it as a plain (non-strict) `z.object`, which by zod default strips unknown keys. Over the real transport, extra keys such as `userId` therefore appear to be stripped before the handler's `.strict()` re-parse sees them, rather than rejected. The "extra keys → INVALID_INPUT" tests call `tool.run` directly. Identity safety does not depend on this, because the identity never comes from arguments.
- **`usesDb` does not match DB use.** The five transaction tools read and write the app DB (runs, tickets, simulation_results) but are not marked `usesDb`, so their aborts are logged but not stored in `tool_aborts`. A test pins the set to exactly five tools: build_txn, build_smart_txn, get_sol_code, reference_calculator, resolve.
- **Log requestId mismatch.** The error log line in defineTool uses `requestId: randomUUID()`, while `reportAbort` uses the real `extra.requestId`. The same call therefore logs two different requestIds.
- **Two Etherscan key names.** get_sol_code reads `ETHERSCAN_API_KEY`, while get_abi's callee reads `ABI_FETCH` (its error cause text says "set ABI_FETCH or ETHERSCAN_API_KEY", but only `ABI_FETCH` is read).
- **get_sol_code is not a thin adapter** (311 lines, its own fetch and parser), unlike the other read tools, which delegate to `core/src/tools/**`. build_txn, build_smart_txn and get_sol_code each duplicate `ADDRESS_REGEX` and `resolveReference`, and build_txn and build_smart_txn duplicate `ethToWei`.
- **Stub-sized files.** `read_chain.ts` (5 lines) is a pure re-export. `fiat_fetch.ts` (11 lines, no trailing newline) and `get_abi.ts` (26) are one-call adapters.
- **Value unit ambiguity in proposals.** The `steps[].value` description says "Wei as a decimal string". However, `buildProposedIntent`, and again `normalizeSteps` in host_runtime, convert any value containing `"."` with `parseEther` (treated as ETH), while a value without a dot stays wei. The conversion is done twice; the second pass is a no-op on already-converted values.
- **Dev stand-ins in production wiring.** The orchestrator in `lazyOrchestrator` uses a pass-through resolver and an allow-all access layer (as the comments state, "the same as `npm run orchestrate`").
- **Enablement vs comments.** `agents/openai-sdk/src/config.ts` says the transaction tools "stay disabled on the server" without `MCP_HOST_USER_ID`. In code, they are enabled whenever `loadConfig` succeeds, and the identity comes per call from `_meta`. MCP_HOST_* is only a fallback.
- **Invalid config path.** When `loadConfig` fails, `close()` only closes the calculator gate (no `closeDatabase()`). `lazyCalculatorGate` then calls `getConfig()`, which retries `loadConfig()` and would throw again (surfacing as REFERENCE_LOOKUP_FAILED).
- **check-mcp is out of date.** `EXPECTED_TOOLS` has 11 names and omits simulate_transaction, simulation_result and execution_transactions. It calls neither propose_transaction nor any transaction tool.
- **Agent allowlist default** lists `get_sol_code` twice.
- **`execution_transactions`** caps the view at 10 steps (`MAX_STEPS`) and can emit `status: "unknown"`, which its tool description does not mention. `simulation_result` slices to 10 after `list(userId, limit)` already limits it (redundant).
- **simulation_result kind.** A proposal stopped by a check (no ticket) is reported as `kind: "dry_run"` (documented in the type comment).
- **Output formats differ.** get_sol_code and fiat_fetch return plain text. Every other tool returns pretty-printed JSON. The success path sets no `structuredContent`; only errors do.
- **Unused categories.** `unauthorized`, `forbidden` and `conflict` have no catalog code.
- **Cosmetic.** registry.ts has inconsistent indentation on the `get_abi` and `extract` entries. utils/errors.ts has an extra-indented `RESULT_SAVE_FAILED` entry.
- **`turnId`** is accepted in `CallHostSchema` but is not read by any tool in this module.
