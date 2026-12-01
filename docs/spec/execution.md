# Execution: tickets, the user's wallet and on-chain checks

## 1. Purpose and scope

> Updated against code on 2026-12-01 (branch `single_agent_and_planner_agent`, migrations through v41). The older top-level [docs/execution.md](../execution.md) is superseded by this file. The earlier approve-then-send model (`approve`, `approved` status, `intentHash` click) no longer exists in the service.

The execution module takes a request that has been checked, simulated, reviewed and *published* as a ticket (`createReviewedExecution().execute()` in [transactions/reviewed-execution.ts](../../core/src/transactions/reviewed-execution.ts), or the older `recordPreparedRun` path) and carries it to the chain. Two executors exist:

1. **User wallet (default).** The backend never signs. The browser claims a step, authorizes the wallet prompt, the wallet signs and sends, and the browser reports the hash. A background watcher verifies each hash on chain with a read-only viem verifier.
2. **Autopay (opt-in per prompt).** A ticket whose stored run carries `autopay.sessionId` is executed by the server-side `AutopayExecutor`, which calls this same `ExecutionService` (`claimStep`, `authorizeWallet`, `submitStep`, `verifyStep`). It is the only path in which the backend signs. See [autopay.md](autopay.md).

Every ticket change goes out on an in-process event bus, which the API host relays to the owner's WebSocket. The model only sees status and counts (`toExecutionStatus`) through the MCP tools `execution_status` and `execution_transactions`.

Implemented since the 2026-11-30 revision of this spec: durable per-wallet claims and attempt IDs (migration 39), step status `skipped` and ticket status `partially_succeeded`, per-step `dependsOn` gating, `authorize` / `release` / `recover` routes, removal of the 10-step cap (migration 41, safe-integer step positions), token-spending evidence from receipts (migration 37), parent-workflow spending/gas limits at publication ([transactions/workflow-limits.ts](../../core/src/transactions/workflow-limits.ts)), and `ticket.verify_step` / `ticket.watch_submitted` WebSocket operations.

| File | Lines | Role |
|---|---|---|
| [execution-events.ts](../../core/src/execution/execution-events.ts) | 65 | `TicketUpdate` payload, `ExecutionEvents` bus interface, in-process implementation |
| [execution.runtime.ts](../../core/src/execution/execution.runtime.ts) | 44 | Connects the service, watcher and event bus (`createExecutionRuntime`) |
| [execution.service.ts](../../core/src/execution/execution.service.ts) | 534 | `ExecutionService`: getTicket / reject / claimStep / authorizeWallet / releaseClaim / submitStep / recoverStep / verifyStep; error codes; model view |
| [execution.types.ts](../../core/src/execution/execution.types.ts) | 123 | Ports: `ExecutionTicketStore`, `ExecutionVerifier`, `Verification`, `MismatchField` |
| [index.ts](../../core/src/execution/index.ts) | 30 | Barrel of the module's public exports |
| [record-prepared-run.ts](../../core/src/execution/record-prepared-run.ts) | 32 | Stores a prepare() run and its ticket in one DB transaction |
| [step-watcher.ts](../../core/src/execution/step-watcher.ts) | 115 | Background loop per submitted step; backoff; resumes on start |
| [token-spending.ts](../../core/src/execution/token-spending.ts) | 27 | `receiptTokenSpending`: net ERC-20 `Transfer` debits of the sender from a receipt |
| [transactions/reviewed-execution.ts](../../core/src/transactions/reviewed-execution.ts) | 135 | Publishes an approved stored simulation as a ticket (TTL remainder, policy fingerprint, workflow limits). Documented in [orchestrator.md](orchestrator.md) |
| [transactions/workflow-limits.ts](../../core/src/transactions/workflow-limits.ts) | 58 | Parent-request prompt/gas budget check at publication |
| [viem-verifier.ts](../../core/src/execution/viem-verifier.ts) | 146 | EOA verifier over viem `PublicClient`; `firstMismatch`; client per chain from config |
| [http/execution-http.ts](../../core/src/execution/http/execution-http.ts) | 228 | Plain `node:http` REST handler for `/execution`, `STATUS_BY_CODE` |
| [domain/execution-ticket.ts](../../core/src/domain/execution-ticket.ts) | 108 | Ticket and step types, status list, transition table, expiry rule (documented in full in [simulator.md](simulator.md)) |
| [repositories/execution-tickets/execution-tickets.repository.ts](../../core/src/repositories/execution-tickets/execution-tickets.repository.ts) | 580 | SQLite store: `executionTicketStore` and helpers (internals in [data-layer.md](data-layer.md)) |
| [repositories/execution-tickets/index.ts](../../core/src/repositories/execution-tickets/index.ts) | 25 | Repository barrel |
| [http/ws/handlers/ticket.handlers.ts](../../core/src/http/ws/handlers/ticket.handlers.ts) | 143 | WebSocket `ticket.subscribe` / `ticket.unsubscribe` / `ticket.verify_step` / `ticket.watch_submitted` (also covered in [http-chat.md](http-chat.md)) |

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

Constants: `TX_HASH = /^0x[0-9a-fA-F]{64}$/`. `RETRYABLE = {conflict, tx_pending, verifier_unavailable}`.

**Types**
- `ExecutionErrorCode`: `ticket_not_found | ticket_expired | invalid_state | intent_hash_mismatch | step_out_of_order | step_already_submitted | step_pending | invalid_input | tx_hash_reused | tx_not_for_ticket | tx_pending | verifier_unavailable | conflict | wallet_request_pending`. (`intent_hash_mismatch` is retained but nothing raises it any more.)
- `VerifyStepResult`: `settled` | `released` (`tx_not_for_ticket`) | `waiting` (`tx_pending` / `verifier_unavailable`) | `skipped`.
- `ExecutionResponse`: `{ok:true, ticket, steps}` | `{ok:false, code, retryable, ticket?}`. The ticket is included on failure only when the caller owns it. `ticket.progress` = `{confirmed, submitted, awaitingWallet, skipped, failed, prepared}` is computed in `#ok`.
- `ExecutionStatus` (model view): `{ticketId, status, stepCount, executedSteps, reasonCode}`.
- `ExecutionServiceDependencies`: `{store, verifier, now?, logger?, events?, mayRequestWallet?, onStepSubmitted?}`. `mayRequestWallet(ticket)` is the host's workflow-cancellation gate: when it returns `false`, `claimStep` and `authorizeWallet` skip all `prepared` steps with `workflow_cancelled` and refuse with `invalid_state`. It never blocks reporting or verifying an already-broadcast hash. [server.ts:131-135](../../core/src/http/server.ts) allows a ticket unless its parent workflow status is something other than `running` / `awaiting_execution`.

**The service never signs or sends.** In wallet mode the user's wallet does; in Autopay mode `AutopayExecutor` produces the signature and then reports the hash through `submitStep` like a wallet would. The service itself has no key access and is not mode-aware: `grep executionMode` over `execution/` finds nothing, so a browser session of the owner could call the same claim/submit routes on an Autopay ticket (see Known issues).

| Method | Behaviour |
|---|---|
| `getTicket(ticketId, context)` | `#owned`, then `#ok`. Reading can expire the ticket (via `store.get`). No event. |
| `reject(ticketId, {reasonCode?}, context)` | Not owned → `ticket_not_found`. Terminal → `invalid_state`. Any step in `claiming`/`signing` → `step_pending`. Otherwise `skipPrepared(ticket, reason or 'user_rejected')` marks every still-`prepared` step `skipped`, then `#refreshTicket` derives the ticket status (`rejected` when every step is skipped; `partially_succeeded`/`failed` otherwise). Submitted steps are untouched and keep being verified. |
| `claimStep(ticketId, {stepIndex, replaces?}, context)` | Atomic (`store.atomic`). Checks: owned; `mayRequestWallet`; safe integer; not expired; status in `awaiting_approval`/`approved`/`executing`; no `mismatch` step; `stepIndex === #nextIndex` and `<= stepCount`; request present and `simulatedBlock !== null`; every `dependsOn` parent is `confirmed` (else `step_pending`); if any step is `skipped` and requests carry fixed nonces → `invalid_state` (fixed-nonce chains cannot skip). Then `store.claimForBroadcast` with a fresh `attemptId = randomUUID()`: `wallet_busy` → `wallet_request_pending`; `step_taken` → `step_already_submitted`. Note the response does not return the attempt ID in a dedicated field: callers read `steps[].attemptId` (the claim is written as the step's `attempt_id`). |
| `authorizeWallet(ticketId, {stepIndex, attemptId}, context)` | Atomic. Re-checks `mayRequestWallet`, expiry (`now >= expiresAt` → `ticket_expired`), terminal/mismatch, dependency confirmation, next index, then `store.authorizeWallet` (`claiming → signing` only for the same `attemptId`; otherwise `conflict`). Moves the ticket to `executing` on first authorization. This is the point after which the wallet may be prompted. |
| `releaseClaim(ticketId, {stepIndex, attemptId, walletRejected?}, context)` | Atomic. `releaseAttempt` returns the step to `prepared` and deletes the wallet claim (from `claiming` when unauthorized, from `signing` when `walletRejected`). With `walletRejected` the step is `skipped` (`wallet_rejected`) and descendants follow via `#refreshTicket`. A `mismatch` step makes the remainder skip. |
| `submitStep(ticketId, {stepIndex, txHash, attemptId?}, context)` | Not owned → `ticket_not_found`. Bad hash / non-safe step → `invalid_input`. Same hash already stored for that step → ok (idempotent). A different hash already stored → `step_already_submitted`. `expired` → `ticket_expired`; status other than `executing` → `invalid_state`; next-index / request / `simulatedBlock` checks as above. `store.claimStep` (needs the step in `signing` with the same `attemptId`): `hash_used` → `tx_hash_reused`, `step_taken` → `step_already_submitted`. Publishes, calls `onStepSubmitted` (the watcher). No TTL check once `executing`. |
| `recoverStep(ticketId, {stepIndex, attemptId, txHash}, context)` | For an interrupted signing attempt where the wallet reported nothing. Requires status `executing`, `stepIndex === #nextIndex`, step in `signing` with that `attemptId`. Verifies the user-supplied hash on chain (`pending` → `tx_pending`, `unavailable` → `verifier_unavailable`, not confirmed/reverted → `tx_not_for_ticket`), checks nonce ordering against peer steps, then records and settles in one transaction. |
| `async verifyStep({ticketId, stepIndex})` | Watcher/WS entry (no host context; the WS handler checks ownership first). `skipped` unless ticket `executing`, step `submitted`, request present, `simulatedBlock` set. Verifier throw is mapped to `unavailable/rpc_error`. Nonce ordering: a step whose mined nonce is not strictly after earlier steps (or before later ones) is treated as unrelated: `releaseStep` sets it back to `signing` with the hash cleared, publishes a `notice {code:'tx_not_for_ticket'}` and returns `released`; the authorized attempt then stays blocked for reconciliation (it is not automatically retried). `confirmed`/`reverted`/`mismatch` → `#settle`, which stores block/nonce, `tokenSpending` (confirmed only) and `reasonCode` (`tx_reverted` or `tx_mismatch_<field>`); a mismatch also skips all remaining `prepared` steps. |
| `listSubmittedSteps(context)` | Owner's `submitted` steps on `executing` tickets, for `ticket.watch_submitted`. |
| `#nextIndex(ticket)` | First request without a step row that is past `claiming`/`signing`, i.e. the first step not yet decided. Steps in `claiming`/`signing` keep their index blocked. |
| `#refreshTicket(id)` | Skips descendants of `skipped/failed/reverted/mismatch` parents (`dependency_failed`). When every step has a row and none is `claiming/signing/submitted`, derives the final status: any `mismatch` → `failed`; all confirmed → `succeeded`; some confirmed → `partially_succeeded` (reason `partial_execution`); all skipped → `rejected`; otherwise `failed`. |
| `#owned` | Rejects non-string/empty/over-128-char ids; applies expiry; returns the ticket only when `ticket.userId === context.userId`. Another user's ticket is indistinguishable from a missing one. |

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

- `EXECUTION_TICKET_STATUSES` = `awaiting_approval, approved, executing, succeeded, partially_succeeded, failed, rejected, expired`.
- `TRANSITIONS`:
  - `awaiting_approval → approved | executing | rejected | expired`
  - `approved → executing | rejected`
  - `executing → executing | succeeded | partially_succeeded | failed | rejected`
  - Terminal: `succeeded`, `partially_succeeded`, `failed`, `rejected`, `expired`.
- `approved` is now only reachable by the store; the service no longer moves a ticket there (first `authorizeWallet` goes `awaiting_approval → executing`).
- `EXPIRABLE = {awaiting_approval}`. `isExpired(t, now)` = expirable and `now >= expiresAt`. An `executing` ticket never expires.
- `ExecutionTicket` adds `executionMode?: 'wallet'|'autopay'`, `autopaySessionRef?`, `warnings?`, `progress?` (see 4.3). `executionMode` is derived from `$.autopay.sessionId` in the stored run (`execution-tickets.repository.ts:316`).
- `ExecutionStepStatus` = `claiming | signing | submitted | confirmed | reverted | mismatch | skipped | failed`. `ExecutionStepRecord` adds `attemptId`. `txHash` is null before broadcast.

### 4.11 repositories/execution-tickets (the store interface execution depends on)

Storage:
- `simulation_results` holds the run; `final_json` supplies `handoff.*`, `$.simulation`, `$.autopay.sessionId`.
- **`execution_trxn_reference`**: one row per step, PK `(execution_id, step_index)`. Since migration 41 the CHECK is `step_index >= 1 AND step_index <= 9007199254740991` (was 1-10). Ticket-level columns are duplicated on every row.
- **`trxn_status`**: one row per step, `status ∈ prepared|claiming|signing|submitted|confirmed|reverted|mismatch|skipped|failed`, `attempt_id`, `tx_hash UNIQUE`, `token_spending_json` (migration 37).
- **`execution_wallet_claims`** (migration 39): PK `(chain_id, wallet_address)`, `UNIQUE(execution_id, step_index)`, `claim_id UNIQUE`. At most one outstanding claim per wallet per chain across all tickets and tabs.

| Function | Behaviour relevant to execution |
|---|---|
| `createExecutionTicket({run, context, ttlMs, now?})` | Requires `awaiting_signature` with handoff, positive integer `ttlMs`, and a saved `simulation_results` row. Inserts `trxn_status` `prepared` and `execution_trxn_reference` `awaiting_approval` with `expires_at = now+ttlMs`. |
| `getExecutionTicket(id, now)` | Reads; if `awaiting_approval` and expired, transitions to `expired` (`ticket_expired`). |
| `transitionExecutionTicket` | Compare-and-set; throws on forbidden moves, on `executedSteps` decreasing or exceeding `stepCount`. |
| `listTicketSteps` | Steps with a row in `trxn_status` that are not plain `prepared`. |
| `listPendingTicketSteps` | All `submitted` steps with a hash (watcher resume). |
| `claimStepForBroadcast` | In one transaction: refuses `wallet_busy` if any other step of the same wallet+chain is `signing` (even from before the claims table) or holds a claim row; `step_taken` if the same step is already claimed by another attempt (unless `replaces` equals the active claim ID); otherwise `prepared → claiming` and writes the claim row. |
| `authorizeWallet` | `claiming → signing` for the exact `attempt_id`. |
| `releaseAttempt` | `claiming|signing → prepared`, clears `attempt_id`, deletes the claim. |
| `claimTicketStep` | Step must be `signing` with the same non-null `attemptId`; a hash already present on any `trxn_status` row → `hash_used`; sets `submitted` and deletes the claim. Same hash again → `same`. |
| `settleTicketStep` | `submitted → confirmed|reverted|mismatch`, guarded by `expectedHash`; stores block, nonce, reason, and `token_spending_json` for confirmed. Throws `invalid_transition` unless exactly one row changed. |
| `releaseTicketStep` | `submitted → signing`, clears hash/block/nonce (uses `Date.now()`, not the service clock). The wallet claim is *not* restored; the step remains blocked as an unresolved `signing` row. |
| `skipPrepared(ticket, reason, now, stepIndex?)` | `prepared → skipped` for one or all steps. |
| `executionTicketStore` | Adapter implementing `ExecutionTicketStore`. |

### 4.12 http/ws/handlers/ticket.handlers.ts

- `MAX_TICKET_SUBSCRIPTIONS = 10`. Ticket IDs match `/^[A-Za-z0-9._:-]{1,128}$/`.
- `TicketHandlerDeps` `{service: Pick<…,'getTicket'|'verifyStep'|'listSubmittedSteps'>, events}`.
- `hostContextOf(session)` → `{userId, walletId: session.address, sessionId: session.authSessionId, source:'USER'}`.
- `createTicketHandlers(deps)` → `[subscribe, unsubscribe, verifyStep, watchSubmitted]`, all `allowed: ['user']` (an agent token cannot use them).
  - `ticket.subscribe`: ownership via `getTicket`; replays the current snapshot; max 10 live subscriptions per socket (`TOO_MANY_SUBSCRIPTIONS` 429); subscription auto-removes after a terminal status.
  - `ticket.unsubscribe`: always succeeds.
  - `ticket.verify_step {ticketId, stepIndex}`: ownership check, then `service.verifyStep`, de-duplicated per `ticketId#stepIndex` through `inFlightVerify`, then replies with the latest snapshot. Lets the client force a check without waiting for the watcher's backoff.
  - `ticket.watch_submitted`: one per socket (`submitted-steps` subscription) through `events.subscribeUser(userId)`; replies with `ticket.submitted` lists of `{ticketId, stepIndex}` for the user's submitted steps, so a reconnecting client can resume waiting.

## 5. Protocols and data formats

### 5.1 Ticket and step state machines

Ticket (`execution_status`):

| From → To | Trigger | Code path |
|---|---|---|
| (none) → `awaiting_approval` | A published review result, or `recordPreparedRun` | `createExecutionTicket` |
| `awaiting_approval → executing` | First successful `authorizeWallet` (or Autopay equivalent) | `authorizeWallet` |
| `awaiting_approval → expired` | Any read at/after `expiresAt` (no event is published) | `getExecutionTicket` |
| `awaiting_approval|executing → rejected` | `reject` when no step is pending and nothing confirmed | `reject` → `#refreshTicket` |
| `executing → succeeded` | Every step confirmed | `#refreshTicket` |
| `executing → partially_succeeded` | All steps decided, at least one confirmed, the rest skipped/reverted | `#refreshTicket` (`partial_execution`) |
| `executing → failed` | Decided with none confirmed and not all skipped, or any `mismatch` | `#refreshTicket` |

Step (`trxn_status.status`):

```
prepared ──claim──► claiming ──authorize──► signing ──report hash──► submitted ──verify──► confirmed
   │                   │ release                │ release(walletRejected)      │            reverted | mismatch
   │                   ▼                        ▼ → skipped                    └─ release (tx_not_for_ticket): back to signing, hash cleared
   └── skipPrepared (user reject / dependency_failed / workflow_cancelled / wallet_rejected / tx mismatch) ──► skipped
```

- Independent steps advance as soon as the hash is acknowledged (`submitted`); the next claim only needs the previous step out of `claiming`/`signing`. A step with `dependsOn` waits for its parents to be `confirmed` (`step_pending`).
- Rejecting one wallet prompt skips that step and its descendants; unrelated prepared steps may continue (not allowed if any request has a fixed `nonce`).
- Cancelling the remainder never undoes submitted transactions.

### 5.2 REST (mounted by the API host at `/execution`; the standalone handler takes a `basePath`)

Route regex: `/tickets/:id[/(reject | steps/:n[/(claim|authorize|release|recover)]) ]`, with `n` a positive integer (no upper bound below the safe-integer check).

| Method and path | Body | Success | Notes |
|---|---|---|---|
| `GET /execution/tickets/:id` | none | 200 `{ok, ticket, steps}` | Owner only |
| `POST …/steps/:n/claim` | `{replaces?: claimId}` | 200 | Atomic wallet claim. `wallet_request_pending` 409 when the wallet+chain already has an open claim |
| `POST …/steps/:n/authorize` | `{attemptId}` | 200 | `claiming → signing` |
| `POST …/steps/:n` | `{txHash, attemptId?}` | **202** | Records the hash; chain check is background |
| `POST …/steps/:n/release` | `{attemptId, walletRejected?}` | 200 | Releases an unauthorized claim or a rejected wallet attempt |
| `POST …/steps/:n/recover` | `{attemptId, txHash}` | 200 | Verifies a hash for an interrupted signing attempt |
| `POST …/reject` | `{reasonCode?}` | 200 | Skips all unsent steps |

There is no `approve` route any more (the handler's header comment at `execution-http.ts:15` still lists it; that is stale).

Common rules:
- Auth: Bearer token → `auth.authenticate(token, ['user'])` → `hostContextOf`. Agent tokens get 401 here.
- Content type must be `application/json` (415 otherwise; blocks cross-site form posts). Body limit **16 KiB** (`maxBodyBytes`, 413), enforced before JSON parsing, and this handler is mounted before `express.json` ([app.ts:76-97](../../core/src/http/app.ts)).
- Errors: 404 `not_found`, 405, 401 `unauthenticated`, `500 internal_error` (no details), service codes per `STATUS_BY_CODE`. Body `{ok:false, code, retryable, ticket?}`.
- No rate limit on these routes.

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
| `EXECUTION_TICKET_TTL_MS` | 900000 (15 min) | `ticketTtlMs` | Age limit of a stored simulation/review. `execute()` computes `remaining = simulation.createdAt + ttl - now` and refuses with `REVIEW_EXPIRED` if it is `<= 0`, so the ticket expires at `simulation.createdAt + ttl`, not `publication + ttl`. Applies only to `awaiting_approval`. |
| `EXECUTION_CONFIRMATIONS` | 1 | `confirmations` | viem `waitForTransactionReceipt.confirmations` |
| `EXECUTION_RECEIPT_TIMEOUT_MS` | 60000 | `receiptTimeoutMs` | timeout of one receipt wait, after which the answer is `pending` |
| `EXECUTION_RPC_TIMEOUT_MS` | 10000 | `rpcTimeoutMs` | viem HTTP transport timeout (`retryCount: 1`) |
| `RPC_URL_<chainId>` | none | `rpcUrls[chainId]` | Matched by `/^RPC_URL_([1-9][0-9]*)$/`. An empty value is skipped. A non-http(s) URL is a `ConfigError`. A chain without an entry gives `no_rpc_for_chain` and the step keeps waiting. |

All four `EXECUTION_*` values are `positiveInt`. HTTP host, origins and sign-in settings belong to the API host (see [http-chat.md](http-chat.md)).

## 6. Interactions with other modules

1. **Propose:** the agent calls MCP `propose_transaction`. `buildProposedIntent` → `Orchestrator.prepare(intent, context)` → `runtime.record` = `recordPreparedRun({run, raw, context, ttlMs: config.execution.ticketTtlMs})`. This stores the `simulation_results` row plus per-step `execution_trxn_reference` and `trxn_status` rows (`awaiting_approval`, `prepared`). The model receives `ticketId` (= runId) and a digest. If storing fails it gets `RUN_NOT_SAVED`. If the call was aborted while saving, `cancelTicket` → MCP-process `service.reject(…, 'run_cancelled')`.
2. **Review:** the frontend `ExecutionView` builds `createExecutionApi({baseUrl: appConfig.executionApiUrl, headers: Bearer})` and opens `openTicketStream` (WS `ticket.subscribe`). It receives the snapshot with real requests and the simulation.
3. **Claim and authorize:** the frontend runner checks that the connected wallet equals `ticket.account.address`, then `POST steps/N/claim` (durable wallet claim, new attempt ID), preflight, `POST steps/N/authorize` (`signing`). Only then does it call the wallet.
4. **Send:** for step N = `executedSteps+1`, the runner switches chain if needed and calls `wallet.sendTransaction(toSendParameters(request))`. It saves the hash in a `PendingHashStore` (key `execution:<ticketId>:step:<N>`), then `POST steps/N {txHash}`. It retries up to 5 times on network errors or `retryable` refusals, with backoff of 500 ms doubling to 8 s.
5. **Record:** `submitStep` → `store.claimStep` (`signing → submitted`, claim deleted) → publish → `watcher.track`. The response is 202. The next independent step may now be claimed.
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
| `ticket_expired` | 410 | no | claimStep, authorizeWallet, submitStep |
| `invalid_input` | 400 | no | claim/release/submit/recover (bad hash or step); also the HTTP layer for bad JSON |
| `invalid_state` | 409 | no | reject (terminal), claim/authorize/release/submit/recover, `mayRequestWallet` false |
| `intent_hash_mismatch` | 409 | no | defined and mapped, no longer raised |
| `step_out_of_order` | 409 | no | submitStep |
| `step_already_submitted` | 409 | no | submitStep (`claim = step_taken`) |
| `step_pending` | 409 | no | reject (claiming/signing step), claim/authorize (unconfirmed `dependsOn` parent) |
| `tx_hash_reused` | 409 | no | submitStep (`claim = hash_used`) |
| `tx_not_for_ticket` | 422 | no | never returned by a user call; it appears only as `VerifyStepResult.code` and in `notice.code` |
| `conflict` | 409 | **yes** | authorize (stale attemptId), recover, atomic-block failure |
| `tx_pending` | 409 | **yes** | recoverStep (hash not mined yet) |
| `verifier_unavailable` | 503 | **yes** | recoverStep (RPC missing/failing) |
| `wallet_request_pending` | 409 | no | claimStep: this wallet+chain already has an open claim (`wallet_busy`) |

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

## 9. Notes and observations (still accurate or newly verified)

- **The MCP process builds its own `ExecutionService`** (`host_runtime.ts`) with no event bus and no watcher. A `reject` from MCP `cancelTicket` publishes nothing to WebSocket subscribers.
- **`userId` is a random UUID**, not the wallet address (`Auth.signUp`); `hostContextOf` uses `session.userId` with `walletId = session.address`.
- **Expiry on read publishes no event.** A subscriber sees `expired` only on its next read.
- **`StepWatcher` has no attempt limit.** A chain with no `RPC_URL_<id>` is retried every 30 s for the process lifetime (`step-watcher.ts:98-110`).
- **In the API host, `createExecutionRequestHandler` gets no `allowedOrigins`** ([app.ts:81-96](../../core/src/http/app.ts)); CORS comes from the earlier Express `cors` middleware.
- **`releaseTicketStep` uses `Date.now()`** instead of the service clock (`execution-tickets.repository.ts:466`).
- **`trxn_status` CHECK allows `failed`**, but nothing writes it. `createExecutionTicket` hardcodes `asset_symbol 'ETH'`.
- **Stale comments:** `execution-http.ts:15` lists a removed `approve` route; `execution.service.ts:94-97` documents `approve`; `ticket.handlers.ts` says "Approving ... stay HTTP POSTs". `docs/execution.md` is superseded (see banner there).

## 10. Trust boundary (enforced in code, outside the LLM)

- The model never sees tickets beyond `toExecutionStatus` counts and sanitized codes; the full ticket (addresses, amounts, calldata) is reachable only by the owning user session over REST/WS (`#owned`, `ticket.userId === context.userId`).
- Ticket creation requires the stored, reviewed simulation and a matching `intentHash` and request list (`reviewed-execution.ts:84-90`), unchanged policy fingerprint (user policies and blocked list hashed, `:24-28,83`), a TTL not elapsed, and parent-workflow limits (`workflow-limits.ts`). The model cannot choose the simulation ID or mode; `execute` only publishes an attempt whose stored review is `approve`/`send`.
- The chain is the authority: a reported hash only counts if the mined transaction has the expected sender, chain, `to`, `value`, `data`, fixed nonce/gas/fees, was mined after the simulated block, and has correct nonce order ([viem-verifier.ts](../../core/src/execution/viem-verifier.ts)). Claude/LLM text cannot mark a step confirmed.
- Wallet mode: the backend holds no key and cannot sign. It can only refuse to hand out claims. A compromised backend could however publish different transaction requests to the user's wallet UI (the user still sees the wallet's own confirmation, which is the real control).
- Autopay mode: the backend signs without a wallet prompt, bounded by the session budget; see [autopay.md](autopay.md) for exactly where the key lives and who can decrypt it.

## 11. Config and env knobs

`EXECUTION_TICKET_TTL_MS` (900000), `EXECUTION_CONFIRMATIONS` (1), `EXECUTION_RECEIPT_TIMEOUT_MS` (60000), `EXECUTION_RPC_TIMEOUT_MS` (10000, `retryCount: 1`), `RPC_URL_<chainId>` (none; required per chain, http/https only). Hard-coded: request body limit 16 KiB (`execution-http.ts` `maxBodyBytes`), ticket id regex `{1,128}`, `MAX_TICKET_SUBSCRIPTIONS = 10`, watcher backoff 1 s doubling to 30 s, `ticket.verify_step` de-duplication. Autopay knobs are in [autopay.md](autopay.md).

## 12. Known issues / limitations / pending work

1. **Execution service is not executor-mode aware.** `claimStep/authorizeWallet/submitStep/releaseClaim/reject` (`execution.service.ts:130-300`) and the REST routes (`execution-http.ts:90-120`) accept any `['user']` session for the ticket owner, including on an Autopay ticket. Nothing server-side stops a browser from claiming/reporting steps of an Autopay ticket concurrently with `AutopayExecutor` (the wallet claim table serializes per wallet+chain, which limits but does not forbid it). The frontend is what keeps Autopay tickets out of the wallet runner.
2. **No idempotency or replay protection on chat/ticket creation.** Wallet claims and attempt IDs deduplicate wallet prompts, but a repeated `chat.send` can create a second cycle (handover section 10). Hash reports are idempotent (same hash returns ok); a different hash for the same step is refused.
3. **Ambiguous pre-hash outcome keeps its claim.** A `signing` step with no hash blocks that wallet+chain (`wallet_request_pending`) until `release`/`recover`; there is no timer. `verifyStep` releasing a mismatching hash sets the step back to `signing` (`execution-tickets.repository.ts:464`) and the wallet claim is not recreated, so such a step can only be resolved through `recover`/`release`. Intended, but requires user action and has no operator tooling.
4. **Ticket TTL measures simulation age.** TTL starts at the stored simulation `createdAt`, so a slow review or clarification leaves a short remaining window (`reviewed-execution.ts:88-89`). Only `awaiting_approval` is marked `expired` (`domain/execution-ticket.ts` `EXPIRABLE`), but `authorizeWallet` compares `now >= ticket.expiresAt` regardless of status (`execution.service.ts:219`). A multi-step ticket that is `executing` therefore cannot authorize its remaining steps after the TTL, while `claimStep` is status-gated only (claims can still be made). The remainder then stays claimed/unsent until released or rejected. `submitStep` and verification are deliberately exempt so broadcast work is never lost.
5. **Gas accounting uses reviewed maxima.** Parent cumulative gas adds the simulation's `maxGasCost` per mined step, not actual receipt fees (`workflow-limits.ts:42-47`).
6. **Rolling daily/monthly policy history counts only `confirmed` steps** (`transaction-spending.repository.ts:35`); submitted or signing transactions do not count until mined, so rapid separate prompts can exceed rolling limits. Parent-workflow checks do refuse publishing while earlier steps are pending.
7. **In-process event bus and watcher are single-host** (`execution-events.ts`, `step-watcher.ts`); the MCP process cannot push updates. SQLite leases assume one coordinator process.
8. **Execution routes have no rate limiting** and rely on global `express.json` not being applied (mounted first). Errors expose only codes; unknown failures return `internal_error`.
9. **Stale ticket body size/limit comments and dead `approve` code paths** remain (section 9). Stale docs elsewhere may still describe a 10-step cap; migration 41 and `TransactionRequestSchema` have no cap.
10. **Stored simulation JSON has a 1,000,000 character per-column bound** (handover section 6); large batches can hit it and fail with an explicit resource error.
11. **Token-spending evidence only from ERC-20 `Transfer` logs where the sender is `from`/`to`** (`token-spending.ts`); rebasing/fee-on-transfer, native ETH sent through internal calls and non-standard events are not captured, so cumulative token budgets are best-effort.
