# Execution: tickets, the user's wallet and on-chain checks

## 1. Purpose and scope

The execution module takes a request that the orchestrator has already checked (a `prepare()` run that ended `awaiting_signature`) and carries it to the chain through the **user's own wallet**. The backend never signs or sends anything. It stores an *execution ticket*. The user approves the exact `intentHash` they reviewed, and the client reports each transaction hash the wallet sent. A background watcher then checks each hash on chain with a read-only viem verifier: sender, block, chain id, to, value, data and any pinned nonce, gas or fees. Every ticket change goes out on an in-process event bus, which the API host relays to the owner's WebSocket. The model only ever sees status and counts (`toExecutionStatus`), through the MCP tools `execution_status` and `execution_transactions`.

| File | Lines | Role |
|---|---|---|
| [execution-events.ts](../../core/src/execution/execution-events.ts) | 63 | `TicketUpdate` payload, `ExecutionEvents` bus interface, in-process implementation |
| [execution.runtime.ts](../../core/src/execution/execution.runtime.ts) | 44 | Connects the service, watcher and event bus (`createExecutionRuntime`) |
| [execution.service.ts](../../core/src/execution/execution.service.ts) | 344 | `ExecutionService`: getTicket / approve / reject / submitStep / verifyStep; error codes; model view |
| [execution.types.ts](../../core/src/execution/execution.types.ts) | 102 | Ports: `ExecutionTicketStore`, `ExecutionVerifier`, `Verification`, `MismatchField` |
| [index.ts](../../core/src/execution/index.ts) | 31 | Barrel of the module's public exports |
| [record-prepared-run.ts](../../core/src/execution/record-prepared-run.ts) | 32 | Stores a prepare() run and its ticket in one DB transaction |
| [step-watcher.ts](../../core/src/execution/step-watcher.ts) | 115 | Background loop per submitted step; backoff; resumes on start |
| [viem-verifier.ts](../../core/src/execution/viem-verifier.ts) | 139 | EOA verifier over viem `PublicClient`; `firstMismatch`; client per chain from config |
| [http/execution-http.ts](../../core/src/execution/http/execution-http.ts) | 199 | Plain `node:http` REST handler for `/execution`, `STATUS_BY_CODE` |
| [domain/execution-ticket.ts](../../core/src/domain/execution-ticket.ts) | 117 | Ticket and step types, status list, transition table, expiry rule (documented in full in [simulator.md](simulator.md)) |
| [repositories/execution-tickets/execution-tickets.repository.ts](../../core/src/repositories/execution-tickets/execution-tickets.repository.ts) | 514 | SQLite store: `executionTicketStore` and helpers (internals in [data-layer.md](data-layer.md)) |
| [repositories/execution-tickets/index.ts](../../core/src/repositories/execution-tickets/index.ts) | 26 | Repository barrel |
| [http/ws/handlers/ticket.handlers.ts](../../core/src/http/ws/handlers/ticket.handlers.ts) | 87 | WebSocket `ticket.subscribe` / `ticket.unsubscribe` (also covered in [http-chat.md](http-chat.md)) |

## 2. Architecture

```
            MCP process (stdio child of agent)                         API host process (npm run http)
 ┌──────────────────────────────────────────────┐   ┌───────────────────────────────────────────────────────────────┐
 │ propose_transaction ─► Orchestrator.prepare() │   │  Express app                                                  │
 │        │                                      │   │   /execution ──► createExecutionRequestHandler ──┐            │
 │        ▼ recordPreparedRun (1 DB txn)         │   │                    (Bearer → hostContextOf)       │            │
 │   saveOrchestratorRun + createExecutionTicket │   │  WebSocket /ws ──► ticket.subscribe handler ──┐   │            │
 │        │                                      │   │                                              │   ▼            │
 │ execution_status / execution_transactions     │   │            ExecutionEvents (in-process) ◄── ExecutionService   │
 │   └► own ExecutionService (no events, no      │   │                 ▲ subscribe     publish        │  ▲ verifyStep │
 │      watcher) .getTicket → toExecutionStatus  │   │                 │                              │  │            │
 │ cancelTicket → service.reject('run_cancelled')│   │   ticket.update to socket        onStepSubmitted  StepWatcher  │
 └───────────────────┬──────────────────────────┘   │                                       └─► track ──┘ (loop/step) │
                     │                              │                                                  │            │
                     ▼                              │                                    ExecutionVerifier (viem)    │
        ┌─────────────────────────────────────────┐ │                                    getChainId / waitForReceipt │
        │ SQLite app DB (shared file)             │◄┼── executionTicketStore ────────────  / getTransaction ──► RPC_URL_<chainId>
        │ simulation_results (final_json.handoff) │ │                                                                 │
        │ execution_trxn_reference (1 row/step)   │ └─────────────────────────────────────────────────────────────────┘
        │ trxn_status (1 row/step: tx hash/state) │
        └─────────────────────────────────────────┘
   Frontend: api.ts (REST) ─ runner.ts (wallet loop) ─ events.ts (WS ticket stream)
```

Data flow: `recordPreparedRun` writes the ticket. The client reads it (`GET`), approves it (`POST approve`), has the wallet send step N and reports the hash (`POST steps/N`, which returns 202). `submitStep` claims the step, publishes an update and calls `watcher.track`. The watcher loops on `verifyStep` → verifier → `settleStep`/`releaseStep` + `transition` → publish. The WS handler forwards each update to the owner's socket.

## 3. Public surface and dependencies

### 3a. Exports used by other modules

| Export | Used by |
|---|---|
| `createExecutionRuntime` | [core/src/http/server.ts](../../core/src/http/server.ts) (API host wiring) |
| `createConfiguredExecutionVerifier` | `http/server.ts`, [core/src/mcp/host_runtime.ts](../../core/src/mcp/host_runtime.ts) |
| `createExecutionService` | `mcp/host_runtime.ts` (MCP process; no events, no watcher) |
| `createExecutionRequestHandler`, `ExecutionService` (type) | [core/src/http/app.ts](../../core/src/http/app.ts) (mounted at `/execution`) |
| `STATUS_BY_CODE` (from `http/execution-http.js`, not in barrel) | `ticket.handlers.ts` |
| `ExecutionEvents`, `ExecutionService`, `TicketUpdate` (types) | `ticket.handlers.ts`; `TicketUpdate` also in [core/src/http/ws/protocol.ts](../../core/src/http/ws/protocol.ts) |
| `toExecutionStatus`, `ExecutionStatus` | MCP tools [execution_status.ts](../../core/src/mcp/mcp_tools/execution_status.ts), [execution_transactions.ts](../../core/src/mcp/mcp_tools/execution_transactions.ts) |
| `recordPreparedRun` | MCP [propose_transaction.ts](../../core/src/mcp/mcp_tools/propose_transaction.ts), [core/scripts/orchestrate.ts](../../core/scripts/orchestrate.ts) |
| `ExecutionService.reject` | `propose_transaction.ts` (`cancelTicket`, reason `run_cancelled`) |
| `createTicketHandlers`, `hostContextOf` | `http/server.ts`; `hostContextOf` also in `http/app.ts` |
| `executionTicketStore` (repository) | `http/server.ts`, `mcp/host_runtime.ts` |
| Everything else in the barrel (`createExecutionHttpServer`, `createViemExecutionVerifier`, `createStepWatcher`, `defaultRetryDelayMs`, `firstMismatch`, `createInProcessExecutionEvents`) | tests only (no other `src` importer found) |

### 3b. Imports from other modules

| From | What |
|---|---|
| `domain/execution-ticket.ts` | `ExecutionTicket`, `ExecutionStepRecord`, statuses, `isTerminal`, `canTransition`, `isExpired` |
| `domain/transaction-request.ts` | `TransactionRequest` (fields compared on chain) |
| `orchestrator` | `HostContext`, `OrchestratorRun`, `safeReasonCode` (`/^[a-z][a-z0-9_]{0,63}$/`, otherwise `invalid_reason_code`), `StepPlan`, `SimulationSummary` |
| `repositories/execution-tickets` | `createExecutionTicket` (record-prepared-run); store implementation |
| `repositories/orchestrator-runs` | `saveOrchestratorRun`, `run-json` helpers |
| `db` | `transaction` (better-sqlite3 `.immediate()`), `execute`, `query`, `queryOne` |
| `logger` | `getLogger`, `Logger` |
| `viem` | `createPublicClient`, `http`, `isAddressEqual`, receipt/tx error classes |
| `http/ws` (`dispatcher`, `errors`, `auth`) | `defineHandler`, `HttpError`, `Session` (ticket handlers only) |
| `config/env.ts` | `config.execution` (passed in by callers, not imported by the module) |

## 4. Per-file reference

### 4.1 execution-events.ts

- **`interface TicketUpdate`** `{ ticket: ExecutionTicket; steps: readonly ExecutionStepRecord[]; notice?: { stepIndex: number; code: 'tx_not_for_ticket'; txHash: string } }`. It holds the full state, not a diff. It is host-only (real addresses and amounts).
- **`interface ExecutionEvents`**: `publish(update): void`; `subscribe(ticketId, listener): () => void` (returns the unsubscribe function).
- **`createInProcessExecutionEvents(): ExecutionEvents & { listenerCount(ticketId?) }`**
  - State: `Map<ticketId, Set<listener>>` held in a closure.
  - `publish` calls a copy of the listener set for `update.ticket.id`. Any listener exception is swallowed, so one broken listener cannot block the others.
  - `subscribe` creates the set on demand. The returned unsubscribe deletes the listener and drops the empty set.
  - `listenerCount(id?)` gives the count for one ticket, or the total across all tickets.
  - Single process only. The doc comment says several instances would need Redis or Postgres pub/sub.

### 4.2 execution.runtime.ts

- **`interface ExecutionRuntime`** `{ service, watcher, events }`.
- **`createExecutionRuntime({ store, verifier, events?, now?, logger?, retryDelayMs? }): ExecutionRuntime`**
  - `events` defaults to `createInProcessExecutionEvents()`.
  - The `ExecutionService` is built with `onStepSubmitted: ref => watcher?.track(ref)`. This is a late binding, because the watcher is created after the service.
  - The `StepWatcher` is built with `{ service, store, retryDelayMs?, logger? }`.
  - No side effects at build time. The caller must call `watcher.start()` after the DB is open and `watcher.stop()` on shutdown. `server.ts` calls `start()` after `listen` and `await stop()` on shutdown.

### 4.3 execution.service.ts

Constants: `TX_HASH = INTENT_HASH = /^0x[0-9a-fA-F]{64}$/`. `RETRYABLE = {'conflict'}`.

**Types**
- `ExecutionErrorCode`: `ticket_not_found | ticket_expired | invalid_state | intent_hash_mismatch | step_out_of_order | step_already_submitted | step_pending | invalid_input | tx_hash_reused | tx_not_for_ticket | conflict`.
- `VerifyStepResult`: `{outcome:'settled', ticket}` | `{outcome:'released', code:'tx_not_for_ticket', ticket}` | `{outcome:'waiting', code:'tx_pending'|'verifier_unavailable'}` | `{outcome:'skipped'}`.
- `ExecutionResponse`: `{ok:true, ticket, steps}` | `{ok:false, code, retryable, ticket?}`. The ticket is included on failure only when the caller owns it.
- `ExecutionStatus` (model view): `{ticketId, status, stepCount, executedSteps, reasonCode}`.
- `ExecutionServiceDependencies`: `{store, verifier, now? (ms, default Date.now), logger? (undefined → shared logger, null → off), events?, onStepSubmitted?}`.

**`toExecutionStatus(ticket): ExecutionStatus`** is pure. It re-sanitizes `reasonCode` with `safeReasonCode` and never includes addresses, amounts or hashes.

**`class ExecutionService`** has private fields `#store #verifier #now #log #events #onStepSubmitted`. The logger is a child with `{module:'execution'}`. Business outcomes are returned as values, never thrown (except store exceptions that escape `get`/`listSteps`/`claimStep`).

| Method | Behaviour |
|---|---|
| `getTicket(ticketId, context)` | `#owned`, then `#ok(ticket)`. Otherwise `ticket_not_found`. Reading can expire the ticket (via `store.get`). No event is published. |
| `approve(ticketId, {intentHash}, context)` | Not owned → `ticket_not_found`. Hash not a 64-hex string → `invalid_input`. Status `approved` with the same hash (case-insensitive) → ok, no move (repeat click). `expired` → `ticket_expired`. Not `awaiting_approval` → `invalid_state`. Hash differs → `intent_hash_mismatch`. Otherwise `#move(awaiting_approval → approved)`. |
| `reject(ticketId, {reasonCode?}, context)` | Not owned → `ticket_not_found`. Terminal → `invalid_state` (including `expired`). Any step with `status==='submitted'` → `step_pending`. Reason: `'user_rejected'` when absent, else `safeReasonCode(input)`. Then `#move(current → rejected)`. Allowed from `awaiting_approval`, `approved` and `executing`. |
| `submitStep(ticketId, {stepIndex, txHash}, context)` | Not owned → `ticket_not_found`. Bad hash or non-safe-integer step → `invalid_input`. The hash is lowercased. `expired` → `ticket_expired`. Status not `approved`/`executing` → `invalid_state`. `stepIndex !== executedSteps+1` or `> stepCount` → `step_out_of_order`. Missing `transactionRequests[stepIndex-1]`, its `stepIndex` mismatching, or `simulatedBlock === null` → `invalid_state`. Then `store.claimStep`: `hash_used` → `tx_hash_reused`, `step_taken` → `step_already_submitted`, while `claimed`/`same` continue. If the status is `approved`, `transition(approved → executing)`; if the re-read status is not `executing` → `conflict` (retryable). Logs, publishes the state, calls `onStepSubmitted({ticketId, stepIndex})` and returns ok. A re-report of the same hash (`same`) publishes and tracks again; the watcher de-duplicates. |
| `async verifyStep({ticketId, stepIndex})` | Takes no host context (watcher only). Returns `skipped` unless the ticket exists, its status is `executing`, the step record is `submitted`, the request exists and `simulatedBlock` is not null. Calls `verifier.verify({request, txHash: step.txHash, afterBlock: BigInt(simulatedBlock)})`; a throw is mapped to `unavailable/rpc_error`. `pending` → `waiting/tx_pending`. `unavailable` → `waiting/verifier_unavailable`. **Nonce order:** if the verification is not `not_for_ticket` and step N-1 has a nonce and `verification.nonce <= previous.nonce`, the step is treated as out of order. `not_for_ticket` or out-of-order → `store.releaseStep`, publish with `notice {stepIndex, code:'tx_not_for_ticket', txHash: step.txHash}` (the *reported* hash), return `released`. `confirmed` → `#settle(status confirmed, mined hash/block/nonce)`, then `#move(executing → succeeded if last step else executing, executedSteps: stepIndex)`. `reverted`/`mismatch` → `#settle` with reason `tx_reverted` or `tx_mismatch_<field>`, then `#move(executing → failed, reasonCode)`. A failed settle (already settled by a concurrent call) → `skipped`. Returns `settled` with the latest ticket. |
| `#settle(input): boolean` | `store.settleStep`; any throw → `false`. |
| `#publish(response, notice?)` | No-op if `!ok` or there is no bus. Otherwise `events.publish({ticket, steps, notice?})`. |
| `#owned(ticketId, context)` | Rejects a non-string id, an empty id or one longer than 128 chars. `store.get(id, now)` (applies expiry). Returns the ticket only if `ticket.userId === context.userId`. |
| `#move(action, ticket, change, stepIndex?)` | `store.transition(id, {...change, now})`. A throw (forbidden move, expired between read and write, bad `executedSteps`) → re-read: `ticket_expired` if the ticket is now expired, else `invalid_state`. `undefined` (compare-and-set lost) → `conflict`. On success: log, `#ok`, publish. |
| `#ok(ticket)` | `{ok:true, ticket, steps: store.listSteps(id)}`. |
| `#fail(action, id, code, ticket?, stepIndex?)` | Logs `{ticketId (≤128 chars), action, code, stepIndex?}` at info. Returns `{ok:false, code, retryable: RETRYABLE.has(code), ticket?}`. |

**`createExecutionService(deps)`** is `new ExecutionService(deps)`.

### 4.4 execution.types.ts

- **`ExecutionTicketStore`**: `get(id, now)` (applies expiry); `transition(id, {from, to, executedSteps?, reasonCode?, now?})` (compare-and-set: `undefined` if no longer in `from`, throws on a forbidden move); `listSteps(ticketId)`; `listPendingSteps()`; `claimStep({ticketId, stepIndex, txHash, now?}) → 'claimed'|'same'|'step_taken'|'hash_used'`; `settleStep({ticketId, stepIndex, status: confirmed|reverted|mismatch, txHash, blockNumber, nonce, reasonCode?, now?})`; `releaseStep(ticketId, stepIndex)`.
- **`VerifyInput`** `{request: TransactionRequest; txHash: 0x…; afterBlock: bigint}`.
- **`MismatchField`**: `chain_id | to | value | data | nonce | gas | max_fee_per_gas | max_priority_fee_per_gas`.
- **`Verification`**:
  - `{kind:'confirmed'|'reverted', txHash, blockNumber: string, nonce: number}`. `txHash` is the mined hash, which differs from the reported one after a replacement.
  - `{kind:'mismatch', …same, field}`.
  - `{kind:'not_for_ticket', reason:'wrong_sender'|'mined_before_simulation'}`.
  - `{kind:'pending'}`.
  - `{kind:'unavailable', reason:'no_rpc_for_chain'|'rpc_wrong_chain'|'rpc_error'}`.
- **`ExecutionVerifier`** `{ verify(input): Promise<Verification> }`. Read-only.

### 4.5 index.ts

Re-exports what §3a lists. It does **not** re-export `STATUS_BY_CODE` or `HttpError`.

### 4.6 record-prepared-run.ts

- **`RecordPreparedRunInput`** `{run: OrchestratorRun; raw: unknown; context: HostContext; ttlMs: number; now?: number}`.
- **`recordPreparedRun(input): {runId, ticket?}`**: inside `transaction()`, `saveOrchestratorRun({run, raw, context, now})`. If `run.result.status !== 'awaiting_signature'`, returns `{runId}`. Otherwise `createExecutionTicket({run, context, ttlMs, now})`. All or nothing; it throws whatever the repository throws (`ExecutionTicketError`, `RangeError`, SQLite errors). No event is published at creation.

### 4.7 step-watcher.ts

- **`defaultRetryDelayMs(attempt)`** = `min(30_000, 1000 · 2^(max(1,attempt)−1))`, giving 1 s, 2 s, 4 s … capped at 30 s.
- **`StepRef`** `{ticketId, stepIndex}`. **`StepWatcherDependencies`** `{service: {verifyStep}, store: Pick<…,'listPendingSteps'>, retryDelayMs?, logger?}`.
- **`class StepWatcher`** has state `#loops: Map<"ticketId#stepIndex", Promise>`, `#abort: AbortController` and `#running`.

| Member | Behaviour |
|---|---|
| `start()` | Idempotent. Sets running and a new AbortController, then `track`s every row of `store.listPendingSteps()` (steps whose `trxn_status.status='submitted'`). Logs `{resumed}`. |
| `track(ref)` | Ignored when stopped or when that key already has a loop. Starts `#watch(ref)` and removes the key on settle. |
| `watching` (getter) | Number of active loops. |
| `async stop()` | Idempotent. Clears running, aborts (interrupting the sleeps) and awaits `allSettled` on the loops. Steps stay `submitted` and resume on the next `start`. An in-flight `verifyStep` (receipt wait up to `receiptTimeoutMs`) is awaited, not cancelled. |
| `async idle()` | Waits until no loops remain. |
| `#watch(ref)` | For attempt = 1,2,…, until aborted: `verifyStep` (a throw counts as `waiting/verifier_unavailable`). Any outcome other than `waiting` ends the loop (logged at debug). Otherwise `sleep(delay(attempt), {signal})`; an abort ends the loop. There is no maximum attempt count, so a step whose chain has no RPC is polled forever at 30 s intervals. |

- **`createStepWatcher(deps)`** is `new StepWatcher(deps)`.

### 4.8 viem-verifier.ts

- **`VerifierChainClient`** = `Pick<PublicClient,'getChainId'|'getTransaction'|'waitForTransactionReceipt'>`.
- **`ViemVerifierOptions`** `{clientFor(chainId) → client|undefined; confirmations; receiptTimeoutMs; pollingIntervalMs?}`.
- **`createViemExecutionVerifier(options).verify({request, txHash, afterBlock})`**:
  1. `clientFor(request.chainId)` returns nothing → `unavailable/no_rpc_for_chain`.
  2. `await client.getChainId() !== request.chainId` → `unavailable/rpc_wrong_chain`.
  3. `waitForTransactionReceipt({hash, confirmations, timeout: receiptTimeoutMs, pollingInterval?, onReplaced})`. `onReplaced` keeps `replaced.transaction` (for example after a "speed up"). A timeout, `TransactionNotFoundError` or `TransactionReceiptNotFoundError` → `pending`. Any other error → `unavailable/rpc_error`.
  4. `transaction = replacement ?? getTransaction({hash: receipt.transactionHash})`. An error here → `rpc_error`.
  5. `!isAddressEqual(tx.from, request.from)` → `not_for_ticket/wrong_sender`.
  6. `receipt.blockNumber <= afterBlock` → `not_for_ticket/mined_before_simulation`.
  7. `firstMismatch(tx, request)` returns a field → `mismatch` with `{field, txHash: tx.hash, blockNumber, nonce}`.
  8. Otherwise `receipt.status==='success'` → `confirmed`, else `reverted`.
  The confirmation depth is enforced by viem's `confirmations` parameter. RPC calls: `eth_chainId`, receipt and block polling, and `eth_getTransactionByHash`. It never signs or sends.
- **`firstMismatch(transaction, request): MismatchField|undefined`** checks in this order:
  1. `chainId`
  2. `to`: a missing `to` (contract creation) counts as a mismatch; otherwise compared with `isAddressEqual`.
  3. `value`: `BigInt` equality.
  4. `data`: lowercase string compare of `tx.input`.
  5. `nonce`, `gas`, `maxFeePerGas`, `maxPriorityFeePerGas`: compared only when the request fixes them.
- **`createConfiguredExecutionVerifier({rpcUrls, confirmations, receiptTimeoutMs, rpcTimeoutMs})`** builds lazy clients and caches one per chain id: `createPublicClient({transport: http(url, {timeout: rpcTimeoutMs, retryCount: 1})})`. No `chain` is set on the client, and `pollingIntervalMs` is not set (viem's default applies).

### 4.9 http/execution-http.ts

- **`ExecutionHttpOptions`**:
  - `service`: `Pick<…, getTicket|approve|submitStep|reject>`
  - `authenticate(req) → HostContext|undefined` (may be async)
  - `basePath?` (default `''`; trailing slashes stripped)
  - `allowedOrigins?` (default none)
  - `maxBodyBytes?` (default 16 KiB)
  - `logger?`
- **`ExecutionRequestHandler`** `(req, res) => void`.
- **`STATUS_BY_CODE`** maps each code to an HTTP status. See §7.
- **`ROUTE`** = `/^\/tickets\/([A-Za-z0-9._:-]{1,128})(?:\/(approve|reject|steps\/([1-9][0-9]?)))?$/`. A step in the path is 1–99.
- **`class HttpError(status, code)`** is internal.
- **`createExecutionRequestHandler(options)`**: the handler runs `handle()` and catches everything. An `HttpError` → `{ok:false, code, retryable: status>=500}`. Anything else → 500 `internal_error` (logged with the error name only). If headers were already sent, the response is just ended.
  - `handle`:
    1. Parse the URL and `applyCors`.
    2. The path must start with `base/` and match `ROUTE`, else 404 `not_found`.
    3. `OPTIONS` → 204 with `allow-methods: GET, POST`, `allow-headers: content-type, authorization`, `max-age: 600`. This comes before the method and auth checks.
    4. The method must be `GET` for `/tickets/:id` and `POST` for the actions, else 405 `method_not_allowed`.
    5. `authenticate`: no context or an empty `userId` → 401 `unauthenticated`.
    6. `GET` → `getTicket` (200).
    7. `POST` → `readJson`, then dispatch: approve 200, reject 200 (`reasonCode` passed only if it is a string), step 202 (`stepIndex: Number(pathStep)`).
  - `reply(res, result, okStatus)`: ok → `{ok:true, ticket, steps}`. Otherwise `STATUS_BY_CODE[code] ?? 400` with `{ok:false, code, retryable, ticket?}`.
  - `applyCors`: only if `Origin` is in `allowedOrigins`. Sets `access-control-allow-origin: <origin>`, `allow-credentials: true` and `vary: Origin`.
  - `readJson`:
    - `content-type` must match `/^application\/json(\s*;|$)/i`, else 415 `unsupported_media_type`.
    - The body is streamed with a running size check; over the limit → 413 `body_too_large`.
    - An empty body becomes `{}`.
    - The JSON must be a non-array object, else 400 `invalid_input`.
- **`sendJson`**: headers `content-type: application/json; charset=utf-8`, `content-length`, `cache-control: no-store`, `x-content-type-options: nosniff`.
- **`createExecutionHttpServer(options)`** → `{server, handler, close()}`. `close` calls `server.close` and `closeIdleConnections()`. Used by tests.

### 4.10 domain/execution-ticket.ts (as execution uses it)

- `EXECUTION_TICKET_STATUSES` = `awaiting_approval, approved, executing, succeeded, failed, rejected, expired`.
- `TRANSITIONS`:
  - `awaiting_approval → approved | rejected | expired`
  - `approved → executing | rejected`
  - `executing → executing | succeeded | failed | rejected`
  - Terminal (no outgoing moves): `succeeded`, `failed`, `rejected`, `expired`.
- `EXPIRABLE = {awaiting_approval}`. `isExpired(t, now)` = expirable and `now >= expiresAt`.
- `canTransition`, `isTerminal` (no outgoing moves) and `isExecutionTicketStatus` are helpers.
- `ExecutionTicket` fields:
  - `id`: the run's `runId`, which is also `ticketId`.
  - `userId`, `sessionId`, `requestId`, `status`.
  - `intentHash`, `chainId`, `account {type, address}`.
  - `simulatedBlock: string|null`.
  - `simulation: SimulationSummary|null`, `plan: StepPlan|null`.
  - `transactionRequests[]`, `stepCount`, `executedSteps`.
  - `reasonCode|null`, `createdAt`, `updatedAt`, `expiresAt` (ms).
- `ExecutionStepStatus` = `submitted | confirmed | reverted | mismatch`.
- `ExecutionStepRecord` = `{ticketId, stepIndex, txHash (lowercase), status, blockNumber|null, nonce|null, reasonCode|null, createdAt, updatedAt}`.

### 4.11 repositories/execution-tickets (the store interface execution depends on)

Storage after migration 24 works as follows:
- `simulation_results` (renamed from `orchestrator_runs`) holds the run. Its `final_json` supplies `handoff.chainId`, `account`, `simulatedBlock`, `transactionRequests`, `plan`, plus `$.simulation`.
- **`execution_trxn_reference`** has one row per step, primary key `(execution_id, step_index)`, `step_index` 1–10. It carries the ticket-level `execution_status`, `step_count`, `executed_steps`, `reason_code`, `expires_at`, `user_id` and `session_id`, duplicated on every step row.
- **`trxn_status`** has one row per step, `id = "<executionId>:<stepIndex>"`, `status ∈ prepared|submitted|confirmed|reverted|mismatch|failed`, and `tx_hash UNIQUE`. It also holds gas, balance and amount columns.

| Function | Behaviour relevant to execution |
|---|---|
| `createExecutionTicket({run, context, ttlMs, now?})` | Requires `awaiting_signature` with a handoff (else `ExecutionTicketError('not_awaiting_signature')`), positive integer `ttlMs` (else `RangeError`), and a saved `simulation_results` row (else `run_not_saved`). For each request it inserts `trxn_status` (`'prepared'`, `asset_symbol 'ETH'`, gas and amount taken from the simulation step) and `execution_trxn_reference` (`'awaiting_approval'`, `expires_at = now+ttlMs`). Returns `read(id)`. |
| `getExecutionTicket(id, now)` (`store.get`) | `read`. If expired, `transition(→ expired, reasonCode 'ticket_expired')`, then re-read. |
| `transitionExecutionTicket(id, change)` (`store.transition`) | Throws `invalid_transition` if `!canTransition`. In a transaction: `undefined` if missing or not in `from`. Throws if expired, unless `to` is `expired` or `rejected`. Throws if `executedSteps` decreases or exceeds `stepCount`. The reason is passed through `safeReasonCode`. `UPDATE … WHERE execution_id AND execution_status=from` affects all step rows. |
| `listTicketSteps` (`store.listSteps`) | Steps whose `trxn_status.tx_hash IS NOT NULL`, ordered by step. Unsent or released steps are not returned. |
| `listPendingTicketSteps` (`store.listPendingSteps`) | All `trxn_status.status='submitted'`, ordered by `created_at`. |
| `claimTicketStep` (`store.claimStep`) | In a transaction. No row → `step_taken`. Row has a hash: `same` if the same hash is still `submitted`, else `step_taken`. The hash exists on any `trxn_status` row → `hash_used`. Otherwise set `submitted` with the hash → `claimed`. |
| `settleTicketStep` (`store.settleStep`) | `UPDATE … WHERE status='submitted'` sets status, the (mined) hash lowercased, block, nonce and reason. Throws `invalid_transition` unless exactly one row changed. |
| `releaseTicketStep` (`store.releaseStep`) | Resets `submitted` → `prepared`, clearing hash, block and nonce. Uses `Date.now()`, not the injected clock. |
| `getExecutionResult` / `listExecutionResults` | Computed on read for terminal tickets. Not used by the execution module. |
| `getTrxnStatus` / `listTrxnForExecution` | Raw `trxn_status` rows. Not used by the execution module. |
| `executionTicketStore` | Object adapter implementing `ExecutionTicketStore` over the functions above. |

### 4.12 http/ws/handlers/ticket.handlers.ts

- `MAX_TICKET_SUBSCRIPTIONS = 10`. `TicketPayload = z.strictObject({ticketId: /^[A-Za-z0-9._:-]{1,128}$/})`.
- `TicketHandlerDeps` `{service: Pick<…,'getTicket'>, events}`.
- **`hostContextOf(session)`** → `{userId: session.userId, walletId: session.address, sessionId: session.sessionId, source:'USER'}`.
- **`createTicketHandlers(deps)`** → `[subscribe, unsubscribe]`, both `allowed: ['user']`.
  - `ticket.subscribe`:
    1. `getTicket(ticketId, hostContextOf(session))`. Not ok → throws `HttpError(STATUS_BY_CODE[code] ?? 400, CODE_UPPERCASE)`, which the dispatcher turns into `{type:'error', replyTo, code, message}`.
    2. Already subscribed → sends `ticket.update` (with `replyTo`) of the current state and keeps one subscription.
    3. `≥ 10` `ticket:` subscriptions → `HttpError(429,'TOO_MANY_SUBSCRIPTIONS')`.
    4. Otherwise `conn.addSubscription('ticket:<id>', cleanup)` and `events.subscribe(id, send)`, then sends the snapshot with `replyTo`.
    5. `send` drops updates after cleanup. When `isTerminal(update.ticket.status)` it calls `conn.removeSubscription`, so nothing follows a final status.
  - `ticket.unsubscribe`: `removeSubscription` and replies `{type:'ticket.unsubscribed', replyTo, ticketId}`. Always succeeds, even when the socket was not subscribed.
  - Both run synchronously, so the snapshot read and the bus subscription happen in the same tick.

## 5. Protocols and data formats

### 5.1 Ticket state machine

| From → To | Trigger | Code path |
|---|---|---|
| (none) → `awaiting_approval` | `prepare()` ended `awaiting_signature`; the MCP `propose_transaction` or the `orchestrate` script calls `recordPreparedRun` | `createExecutionTicket` |
| `awaiting_approval → approved` | User: `POST …/approve` with the matching `intentHash` | `approve` |
| `awaiting_approval → rejected` | User: `POST …/reject`; MCP cancel (`run_cancelled`) | `reject` |
| `awaiting_approval → expired` | Any read at or after `expiresAt` (`reasonCode ticket_expired`); no event is published | `getExecutionTicket` |
| `approved → executing` | First `POST …/steps/1` that claims the step | `submitStep` |
| `approved → rejected` | User or wallet decline (`wallet_rejected` from the frontend runner) | `reject` |
| `executing → executing` | Step N < stepCount confirmed (`executedSteps = N`) | `verifyStep` (watcher) |
| `executing → succeeded` | Last step confirmed | `verifyStep` |
| `executing → failed` | Step reverted (`tx_reverted`) or mismatched (`tx_mismatch_<field>`) | `verifyStep` |
| `executing → rejected` | User reject between steps (refused while a step is `submitted`) | `reject` |

Step (`trxn_status`) lifecycle: `prepared` → (claim) `submitted` → (settle) `confirmed` | `reverted` | `mismatch`, or (release) back to `prepared`. The `failed` value is allowed by the CHECK constraint but nothing writes it.

### 5.2 REST (mounted by the API host at `/execution`; the standalone handler takes a `basePath`)

| Method and path | Body | Success | Possible errors |
|---|---|---|---|
| `GET /execution/tickets/:id` | none | 200 `{ok:true, ticket, steps}` | 401, 404 |
| `POST /execution/tickets/:id/approve` | `{"intentHash":"0x<64 hex>"}` | 200 | 400, 401, 404, 409, 410, 413, 415 |
| `POST /execution/tickets/:id/steps/:n` (n 1–99) | `{"txHash":"0x<64 hex>"}` | **202** | 400, 401, 404, 409 (out of order, already submitted, reused, state, conflict), 410, 413, 415 |
| `POST /execution/tickets/:id/reject` | `{"reasonCode"?: "lower_snake"}` | 200 | 401, 404, 409 (`invalid_state`, `step_pending`, `conflict`), 413, 415 |
| `OPTIONS` on any matching path | none | 204 (standalone; in the API host the Express `cors` middleware runs first) | 404 on a non-matching path |

Common rules:
- Auth: the API host uses `Authorization: Bearer <token>` → `auth.authenticate(token, ['user'])` → `hostContextOf`.
- Body limit: 16 KiB.
- Any route: 404 `not_found` for a wrong path, 405 `method_not_allowed` for a wrong method, 500 `internal_error`.
- Error body: `{ok:false, code, retryable, ticket?}`.

### 5.3 Event bus and WebSocket payloads

`events.publish(TicketUpdate)` fires after:
- every successful `#move` (approve, reject, verify confirmed/failed);
- every successful `submitStep` (including a re-report of the same hash);
- every release (with `notice`).

It does not fire on reads, on expiry or at creation.

```
→ {id, type:"ticket.subscribe",   payload:{ticketId}}
← {type:"ticket.update", replyTo:id, ticketId, update:{ticket, steps}}          snapshot
← {type:"ticket.update", ticketId, update:{ticket, steps, notice?}}             each change; stops after a terminal status
→ {id, type:"ticket.unsubscribe", payload:{ticketId}}
← {type:"ticket.unsubscribed", replyTo:id, ticketId}
← {type:"error", replyTo:id, code:"TICKET_NOT_FOUND"|"TICKET_EXPIRED"|"TOO_MANY_SUBSCRIPTIONS"|…, message}
```

### 5.4 Ticket JSON (illustrative shape; values invented)

```json
{
  "ok": true,
  "ticket": {
    "id": "run-1a2b", "userId": "8c1f…uuid", "sessionId": "s1", "requestId": "req-…",
    "status": "executing", "intentHash": "0x…64hex", "chainId": 31337,
    "account": { "type": "eoa", "address": "0xf39F…2266" },
    "simulatedBlock": "100",
    "simulation": { "steps": [ { "nativeChange": "-100000000000000000", "gasUsed": "21000", "gasCost": "…", "tokenChanges": [] } ] },
    "plan": { "originalStepCount": 2, "keptSteps": [1, 2], "droppedSteps": [] },
    "transactionRequests": [
      { "stepIndex": 1, "chainId": 31337, "from": "0xf39F…", "to": "0x7099…", "value": "100000000000000000", "data": "0x" }
    ],
    "stepCount": 2, "executedSteps": 1, "reasonCode": null,
    "createdAt": 1700000000000, "updatedAt": 1700000005000, "expiresAt": 1700000900000
  },
  "steps": [
    { "ticketId": "run-1a2b", "stepIndex": 1, "txHash": "0x…", "status": "confirmed", "blockNumber": "101", "nonce": 0,
      "reasonCode": null, "createdAt": 1700000003000, "updatedAt": 1700000005000 }
  ]
}
```

The exact `simulation` shape is defined in the orchestrator (`SimulationSummary`); see [orchestrator.md](orchestrator.md) and [simulator.md](simulator.md).

### 5.5 Environment variables ([core/src/config/env.ts](../../core/src/config/env.ts) → `config.execution`)

| Variable | Default | Field | Use |
|---|---|---|---|
| `EXECUTION_TICKET_TTL_MS` | 900000 | `ticketTtlMs` | `recordPreparedRun` ttl (approval window) |
| `EXECUTION_CONFIRMATIONS` | 1 | `confirmations` | viem `waitForTransactionReceipt.confirmations` |
| `EXECUTION_RECEIPT_TIMEOUT_MS` | 60000 | `receiptTimeoutMs` | timeout of one receipt wait, after which the answer is `pending` |
| `EXECUTION_RPC_TIMEOUT_MS` | 10000 | `rpcTimeoutMs` | viem HTTP transport timeout (`retryCount: 1`) |
| `RPC_URL_<chainId>` | none | `rpcUrls[chainId]` | Matched by `/^RPC_URL_([1-9][0-9]*)$/`. An empty value is skipped. A non-http(s) URL is a `ConfigError`. A chain without an entry gives `no_rpc_for_chain` and the step keeps waiting. |

All four `EXECUTION_*` values are `positiveInt`. HTTP host, origins and sign-in settings belong to the API host (see [http-chat.md](http-chat.md)).

## 6. Interactions with other modules

1. **Propose:** the agent calls MCP `propose_transaction`. `buildProposedIntent` → `Orchestrator.prepare(intent, context)` → `runtime.record` = `recordPreparedRun({run, raw, context, ttlMs: config.execution.ticketTtlMs})`. This stores the `simulation_results` row plus per-step `execution_trxn_reference` and `trxn_status` rows (`awaiting_approval`, `prepared`). The model receives `ticketId` (= runId) and a digest. If storing fails it gets `RUN_NOT_SAVED`. If the call was aborted while saving, `cancelTicket` → MCP-process `service.reject(…, 'run_cancelled')`.
2. **Review:** the frontend `ExecutionView` builds `createExecutionApi({baseUrl: appConfig.executionApiUrl, headers: Bearer})` and opens `openTicketStream` (WS `ticket.subscribe`). It receives the snapshot with real requests and the simulation.
3. **Approve:** `runner.runTicket` checks that the connected wallet equals `ticket.account.address` (otherwise `wrong_account`), then `POST approve {intentHash}` → `approved`, published.
4. **Send:** for step N = `executedSteps+1`, the runner switches chain if needed and calls `wallet.sendTransaction(toSendParameters(request))`. It saves the hash in a `PendingHashStore` (key `execution:<ticketId>:step:<N>`), then `POST steps/N {txHash}`. It retries up to 5 times on network errors or `retryable` refusals, with backoff of 500 ms doubling to 8 s.
5. **Record:** `submitStep` → `claimStep` → (first step) `approved → executing` → publish → `watcher.track`. The response is 202.
6. **Verify:** the `StepWatcher` loops `verifyStep` → viem verifier against `RPC_URL_<chainId>` → settle and transition (or release with notice) → publish. Retries use backoff while the result is pending or unavailable.
7. **Push:** the WS handler forwards each `TicketUpdate` to the owner's socket. The runner's `waitFor` resolves on `executedSteps ≥ N`, a final status, or a `notice` for this exact hash (outcome `not_for_ticket`).
8. **Wallet decline:** an EIP-1193 4001 error → runner `POST reject {reasonCode:'wallet_rejected'}`.
9. **Model status:** MCP `execution_status` / `execution_transactions` → the MCP-process `ExecutionService.getTicket(ticketId, hostContext)` (the same SQLite file) → `toExecutionStatus`. `execution_transactions` adds one row per step (≤10): `not_sent | submitted | confirmed | reverted | mismatch | unknown` plus a sanitized `reasonCode`. Not owned gives the tool error `TICKET_NOT_FOUND`.
10. **Restart:** `server.ts` calls `getDb()`, builds the runtime, listens, then `watcher.start()` resumes all `submitted` steps. On shutdown it awaits `watcher.stop()`.

## 7. Error model

**Service codes (`ExecutionErrorCode`) and HTTP mapping (`STATUS_BY_CODE`)**

| Code | HTTP | Retryable | Raised by |
|---|---|---|---|
| `ticket_not_found` | 404 | no | all user calls (missing, not owned, or bad id) |
| `ticket_expired` | 410 | no | approve, submitStep, `#move` race |
| `invalid_input` | 400 | no | approve (bad hash), submitStep (bad hash or step); also the HTTP layer for bad JSON |
| `invalid_state` | 409 | no | approve, reject (terminal), submitStep, `#move` throw |
| `intent_hash_mismatch` | 409 | no | approve |
| `step_out_of_order` | 409 | no | submitStep |
| `step_already_submitted` | 409 | no | submitStep (`claim = step_taken`) |
| `step_pending` | 409 | no | reject |
| `tx_hash_reused` | 409 | no | submitStep (`claim = hash_used`) |
| `tx_not_for_ticket` | 422 | no | never returned by a user call; it appears only as `VerifyStepResult.code` and in `notice.code` |
| `conflict` | 409 | **yes** | submitStep, `#move` (compare-and-set lost) |

**HTTP-layer codes:** `not_found` 404, `method_not_allowed` 405, `unauthenticated` 401, `unsupported_media_type` 415, `body_too_large` 413, `invalid_input` 400, `internal_error` 500 (retryable true).

**WS:** a refusal becomes `HttpError(status, CODE.toUpperCase())`, for example `TICKET_NOT_FOUND`, plus `TOO_MANY_SUBSCRIPTIONS` (429).

**Repository:** `ExecutionTicketError{code: not_awaiting_signature | run_not_saved | invalid_transition}`; `RangeError` (ttl). The service catches these from `transition` and `settleStep`. `recordPreparedRun` lets them propagate.

**Verifier:** never throws by design. Its errors are mapped to `pending` or `unavailable`. The service also catches any throw, and so does the watcher.

## 8. Tests

| File | Verifies |
|---|---|
| [test/unit/execution/execution.config.test.ts](../../core/test/unit/execution/execution.config.test.ts) | Defaults (ttl 900000, confirmations 1, receipt 60000); `RPC_URL_<id>` mapping ignores malformed keys; a non-http URL raises `ConfigError` |
| [test/unit/execution/execution-http.test.ts](../../core/test/unit/execution/execution-http.test.ts) | 401/404/405 (no SSE `/events` route), owner vs other user (404), `no-store`; 415/400/413/409/200 body rules; step answers 202 at once, out of order → 409, reject under a pending step → 409; CORS allow-list and preflight; watcher restart resumes a step left `submitted` |
| [test/unit/execution/execution.service.test.ts](../../core/test/unit/execution/execution.service.test.ts) | Happy path over 3 steps with `afterBlock = 100n`; published sequence `approved`/`executing`; ownership hiding; intent hash match, case-insensitivity and repeat click; expiry; approval required; strict order; pending and re-report; cross-ticket hash reuse; release with notice; nonce ordering; replacement hash recorded; revert and mismatch fail with codes; verifier throw → waiting; concurrent verify settles once; skipped cases; reject before, after and between steps and reason sanitizing; `step_pending`; model view leaks nothing |
| [test/unit/execution/step-watcher.test.ts](../../core/test/unit/execution/step-watcher.test.ts) | Loops until not waiting; dedup per step; `start` resumes pending steps; a throw counts as waiting; `stop` interrupts sleeps and later `track` calls are ignored; backoff values 1 s/2 s/4 s/30 s cap |
| [test/integration/execution/execution.e2e.test.ts](../../core/test/integration/execution/execution.e2e.test.ts) | (`RUN_EXECUTION_E2E=1`, Anvil) SIWE sign-in → approve → wallet sends → 202 → watcher → WS push → succeeded with the balance delta, and nothing pushed after the final state; tampered value → `failed`/`tx_mismatch_value`; pre-simulation tx → notice, `executedSteps` 0 |
| [test/integration/execution/viem-verifier.integration.test.ts](../../core/test/integration/execution/viem-verifier.integration.test.ts) | (Anvil) confirmed with block and nonce; mismatch on value/to/data/nonce/gas, while pinned matching nonce and gas confirm; wrong sender; mined at the simulated block; reverted contract; unknown hash → pending; `no_rpc_for_chain` and `rpc_wrong_chain` |
| [test/unit/repositories/execution-tickets.repository.test.ts](../../core/test/unit/repositories/execution-tickets.repository.test.ts) | Ticket created from an `awaiting_signature` run (fields, simulation, plan); refuses a non-awaiting run, duplicates, ttl 0 and an unsaved run (`run_not_saved`); happy-path transitions; compare-and-set; forbidden and terminal moves; `executedSteps` monotonic; expiry only while awaiting approval; reason sanitizing; computed results for succeeded, rejected, failed and expired; no result while running |

## 9. Notes and observations

- **docs/execution.md is out of date on storage.** It describes the tables `execution_tickets`, `execution_ticket_steps` and `execution_results` and a join to `orchestrator_runs`. Migration 24 renamed `orchestrator_runs` to `simulation_results`, replaced those tables with `execution_trxn_reference` and `trxn_status`, and dropped all three. `execution_results` no longer exists: `getExecutionResult` computes the result on read, so the doc's "written in the same transaction" claim is wrong. Migration 24 only migrated tickets that had step rows, so tickets with nothing sent before the migration got no rows.
- **The repository test still checks `PRAGMA table_info(execution_tickets)`.** That table no longer exists, so the assertion ("no `_json` column") passes trivially.
- **docs/execution.md says "The same `execution.service` serves the `execution_status` MCP tool".** That is wrong. The MCP process builds its own `ExecutionService` (`host_runtime.ts`) with no event bus and no watcher. A `reject` from MCP `cancelTicket` (`run_cancelled`) therefore publishes nothing to WebSocket subscribers in the API host.
- **docs/execution.md says a signed-in user's `userId` is their lowercase wallet address.** `Auth.signUp` creates `userId = randomUUID()` (auth.ts comment: "not the wallet address"), and `hostContextOf` uses `session.userId` with `walletId = session.address`.
- **docs/execution.md's verifier diagram puts the nonce check after the mismatch check.** In code, the nonce-order check is in `verifyStep` and runs before `mismatch`/`reverted` are acted on. A mismatched or reverted tx with a nonce ≤ the previous step's is released (`tx_not_for_ticket`), not failed.
- **docs/execution.md lists five `execution_transactions` statuses.** The code can also return `unknown`.
- **`STATUS_BY_CODE.tx_not_for_ticket` (422) is unreachable** through the service's user calls.
- **Expiry on read publishes no event.** A subscriber sees `expired` only on its next read or re-subscribe.
- **Ticket-level columns are duplicated** on every `execution_trxn_reference` row. `read()` uses `LIMIT 1`, and `transition` updates all rows (`changes < 1` check).
- **`releaseTicketStep` uses `Date.now()`** instead of the service clock and does not clear `reason_code`.
- **`trxn_status` CHECK allows `failed`**, but nothing writes it. `createExecutionTicket` hardcodes `asset_symbol 'ETH'`.
- **The route accepts step numbers 1–99**, but the DB CHECK, `TransactionRequestSchema` and `execution_transactions` cap steps at 10. Steps above `stepCount` get `step_out_of_order`.
- **In `reject`, the "no submitted step" check and the transition are separate store calls.** Each is synchronous SQLite, but they do not run inside one DB transaction.
- **In `verifyStep`, a settled step whose ticket `#move` then fails** (conflict or invalid) leaves the step settled while the ticket's `executedSteps` is not advanced. The result is still reported as `settled`.
- **The StepWatcher has no attempt limit.** A chain with no RPC (`no_rpc_for_chain`) is retried every 30 s for as long as the process lives.
- **In the API host, `createExecutionRequestHandler` gets no `allowedOrigins`.** CORS there comes from the Express `cors` middleware mounted earlier, so the handler's own CORS and `OPTIONS` code only applies to standalone use.
- **The execution-http unit test file still has a section header `// --- Server-Sent Events ---`** above a watcher-restart test. The SSE route was removed.
