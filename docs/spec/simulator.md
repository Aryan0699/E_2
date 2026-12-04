# Transaction Simulator, Domain Model and Shared JSON Contracts

## 1. Purpose & scope

The simulator runs an `ExecutionIntent` (an ordered plan of 1–10 native-ETH or ERC-20 `transfer` steps from one
account) on a local **Anvil fork** and returns a factual, schema-checked `SimulationReport`: per-step status and gas,
the account's ETH and token balances before/after, and fixed-vocabulary `notices`. It never decides allow/deny, never
signs and never broadcasts; it impersonates the EOA only inside the local fork. Two entry points exist: a one-shot
`Simulator.simulate()` on a shared, supervised fork that is snapshotted/reverted around every run, and a
`SessionSimulator.openSession()` pool that gives each request its own private fork on which steps run one at a time
(the orchestrator uses this one). The `core/src/domain` folder holds the shared contracts consumed across the
backend: `ExecutionIntent` (+ canonical hash), `SimulationReport`, `TransactionRequest` and `ExecutionTicket`.
Their language-neutral twins live in `contracts/*.schema.json`.

| File | Lines | Role |
|---|---|---|
| [simulator.types.ts](../../core/src/simulator/simulator.types.ts) | 39 | `Simulator`, `SessionSimulator`, `SimulationSession`, `SimulationForkInfo` interfaces |
| [simulator.errors.ts](../../core/src/simulator/simulator.errors.ts) | 99 | `SimulatorError`, error codes, stages, retryability |
| [index.ts](../../core/src/simulator/index.ts) | 201 | Public barrel (re-exports domain schemas too) |
| [chain-fork.ts](../../core/src/simulator/chain-fork.ts) | 542 | RPC client + chain-ID check, snapshot/revert isolation, managed Anvil process, free-port finder |
| [request-adapter.ts](../../core/src/simulator/request-adapter.ts) | 94 | Intent validation wrapper, ERC-20 calldata decoder, state-read plan |
| [state-cache.ts](../../core/src/simulator/state-cache.ts) | 217 | Pinned-block state reader (balance, nonce, token balance/metadata, code kind) — no caching despite the name |
| [report-adapter.ts](../../core/src/simulator/report-adapter.ts) | 386 | Facts → `SimulationReport`; notices and "balances explained" logic |
| [session-pool.ts](../../core/src/simulator/session-pool.ts) | 352 | `ForkSessionPool` (one fork per session, slot cap, timeouts, PID tracking), `PooledSession` |
| [simulator.service.ts](../../core/src/simulator/simulator.service.ts) | 506 | `SimulatorService`, `SupervisedSimulator`, runtime factories, `createSimulatorContainer` |
| [eoa/eoa-executor.ts](../../core/src/simulator/eoa/eoa-executor.ts) | 532 | Impersonated EOA execution of steps on Anvil; receipts, gas facts, Transfer-log decoding |
| [eoa/eoa-simulator.ts](../../core/src/simulator/eoa/eoa-simulator.ts) | 264 | One-shot EOA pipeline inside snapshot isolation; restore verification |
| [eoa/eoa-session.ts](../../core/src/simulator/eoa/eoa-session.ts) | 191 | Step-by-step EOA session on a private fork; `cutIntent` |
| [eoa/failure-reasons.ts](../../core/src/simulator/eoa/failure-reasons.ts) | 99 | Fixed failure-reason vocabulary and error→category classifiers |
| [domain/execution-intent.ts](../../core/src/domain/execution-intent.ts) | 203 | `ExecutionIntent` zod schema, canonicalisation, Keccak intent hash |
| [domain/call-annotations.ts](../../core/src/domain/call-annotations.ts) | 63 | Builder call annotations (`function_name`, `input_types`, `parameter_tags`) and `decodeAnnotatedCall` against calldata; validated inside `ExecutionIntentSchema` |
| [domain/simulation-report.ts](../../core/src/domain/simulation-report.ts) | 232 | `SimulationReport` zod schema with cross-field invariants |
| [domain/transaction-request.ts](../../core/src/domain/transaction-request.ts) | 68 | Unsigned wallet `TransactionRequest` schema + `intentToTransactionRequests` |
| [domain/execution-ticket.ts](../../core/src/domain/execution-ticket.ts) | 108 | `ExecutionTicket` / `ExecutionStepRecord` types, status state machine |
| [contracts/transaction-request.schema.json](../../contracts/transaction-request.schema.json) | 43 | JSON Schema for `TransactionRequest` |
| [contracts/execution-intent.schema.json](../../contracts/execution-intent.schema.json) | 102 | JSON Schema for `ExecutionIntent` |
| [contracts/simulation-report.schema.json](../../contracts/simulation-report.schema.json) | 198 | JSON Schema for `SimulationReport` |
| [core/scripts/simulate.ts](../../core/scripts/simulate.ts) | 126 | `npm run sim` CLI (one-shot or `--steps`) |
| [docs/simulator.md](../simulator.md) | 266 | Older narrative doc (context only; see §9 for discrepancies) |

Tests and fixtures are listed in §8.

## 2. Architecture

```
                         ExecutionIntent (unknown input)
                                   │
          ┌────────────────────────┴─────────────────────────────┐
          │ one-shot                                             │ step-by-step (production path)
          ▼                                                      ▼
  SupervisedSimulator.simulate()                       ForkSessionPool.openSession()
   • parseIntentForSimulation                           • parseIntentForSimulation, EOA only
   • #acquire(): reuse healthy runtime or               • start-failure window check
     start one (backoff, restart cap)                   • #acquireSlot() (maxSessions, wait queue)
   • #withTimeout(timeoutMs)                            • startRuntime() = startSessionRuntime()
          │                                                │   findFreeLocalPort → AnvilForkProcess
          ▼                                                │   (2 attempts) → viem clients
  SimulatorRuntime (startSimulatorRuntime)                 ▼
   AnvilForkProcess on SIMULATOR_PORT              runtime.openSession = EoaSimulationSession.open
   └─ SimulatorService ──► EoaSimulator              • validateRpcChain, read before-state, base fee
                            │                        wrapped in PooledSession (step/session timers)
                            ▼                                │
              AnvilSnapshotIsolation.run(op, verify)         ▼ runStep(N)  (1,2,3… in order)
               getBlockNumber + evm_snapshot          EoaExecutor.executeStep(intent, N)
               ┌── op ─────────────────────────┐      (no revert between steps)
               │ SimulatorStateReader.read     │      SimulatorStateReader.read(before @pinned,
               │ readBaseFee                   │         after @latest) for cutIntent(intent,N)
               │ EoaExecutor.execute (all)     │              │
               │ discoverUnnamedTokens → reread│              │
               │ read after-state              │              │
               └───────────────────────────────┘              │
               evm_revert, block check, verify                │
               (sameObservedState) else RESTORE_FAILED        │
                            │                                 │
                            └──────────────┬──────────────────┘
                                           ▼
                          buildEoaSimulationReport (report-adapter)
                           • gas per step, totals • balance diffs • notices
                           • parseSimulationReport (domain zod) → SimulationReport
```

Chain access is always through viem clients pointed at the local fork (`http://127.0.0.1:<port>`); the upstream
`forkUrl` is only passed to Anvil's command line.

## 3. Public surface & dependencies

### 3a. Exports used by other modules

| Export | Consumers (non-test) |
|---|---|
| `ForkSessionPool`, `startSessionRuntime` | [mcp/host_runtime.ts](../../core/src/mcp/host_runtime.ts) (builds the production pool lazily and passes it as the orchestrator's `simulator`), [scripts/orchestrate.ts](../../core/scripts/orchestrate.ts), [scripts/simulate.ts](../../core/scripts/simulate.ts) |
| `parseExecutionIntent` | host_runtime (resolver `materializeExecutionIntent`), orchestrator.ts, scripts/orchestrate.ts |
| `ExecutionAccountSchema`, `ExecutionStepSchema`, `ExecutionAccount` | host_runtime, mcp_tools/propose_transaction.ts, mcp_tools/simulate_transaction.ts (type) |
| `SimulatorError`, `SIMULATOR_ERROR_CODES`, `hashExecutionIntent`, `ExecutionIntent`, `IntentHash`, `SimulationReport`, `SimulatorErrorCode` | orchestrator.ts, orchestrator.types.ts, orchestrator.result.ts, simulation-summary.ts, simulation-digest.ts |
| `decodeErc20TransferData` | orchestrator/adapters/policy-engine.adapter.ts, scripts/orchestrate.ts |
| `ExecutionIntent`, `SimulationReport` (types) | repositories/orchestrator-runs |
| `createSimulatorContainer`, `SimulatorContainer` | re-exported by [core/src/container.ts](../../core/src/container.ts); called only by scripts/simulate.ts and simulator integration tests |
| `TransactionRequestSchema`, `intentToTransactionRequests`, `TransactionRequest` (domain, not via simulator barrel) | orchestrator.ts / orchestrator/index.ts (re-export), execution/viem-verifier.ts, execution/execution.types.ts, repositories/execution-tickets |
| `ExecutionTicket`, `ExecutionStepRecord`, `canTransition`, `isTerminal`, `isExpired`, `isExecutionTicketStatus` (domain) | repositories/execution-tickets, execution/execution.service.ts, execution-events.ts, record-prepared-run.ts, execution.types.ts, http/ws/handlers/ticket.handlers.ts (`isTerminal`) |

The orchestrator depends on structural ports `SessionSimulatorPort` / `SimulationSessionPort`
([orchestrator.types.ts](../../core/src/orchestrator/orchestrator.types.ts)) that `ForkSessionPool` / `PooledSession`
satisfy. Mirrors outside core: `core/src/reference-resolver.ts` ("Mirrors execution-intent.schema.json v1") and
`frontend/src/features/execution/types.ts` (refers to `transaction-request.schema.json`).

### 3b. Imports from other modules

| Import | From | Used in |
|---|---|---|
| `AppConfig` (type) | config/env.ts | simulator.service.ts, scripts/simulate.ts (`loadConfig`) |
| `Logger` (type), `createLogger` | logger/logger.ts | simulator.service.ts, scripts/simulate.ts |
| `SimulationSummary` (type) | orchestrator/simulation-summary.ts | domain/execution-ticket.ts |
| `StepPlan` (type) | orchestrator/orchestrator.result.ts | domain/execution-ticket.ts |
| `viem` | npm | clients, ABI, errors, `keccak256`, `parseEventLogs` |
| `zod` | npm | domain schemas |
| `node:child_process`, `node:net`, `node:crypto` | Node | Anvil spawn, free port, `randomUUID` |

## 4. Per-file reference

### 4.1 simulator.types.ts

| Type | Members |
|---|---|
| `Simulator` | `simulate(intent: ExecutionIntent): Promise<SimulationReport>` |
| `SimulationSession` | `readonly stepCount`; `readonly fork?: SimulationForkInfo`; `runStep(stepIndex)` — must be called 1,2,3…; `rewindTo?(prefixLength, nextIntent)` — restores checkpoint at `prefixLength`, recreates consumed snapshot, and rebinds to `nextIntent`; `SESSION_INVALID` after a failed step or out of order; `close()` idempotent, destroys fork |
| `SimulationForkInfo` | `pid: number \| undefined`, `port: number` (loopback port; never upstream URL) |
| `SessionSimulator` | `openSession(intent): Promise<SimulationSession>` |

Contract stated in the file: `runStep(N)` returns what `simulate()` returns for the intent cut to its first N steps
(intentHash of steps[0..N], balances from before step 1 to after step N, one entry per step 1..N).

### 4.2 simulator.errors.ts

- `SIMULATOR_ERROR_CODES` (17): `INVALID_INTENT, RPC_CONFIGURATION_INVALID, RPC_UNAVAILABLE, CHAIN_MISMATCH,
  FORK_CONFIGURATION_INVALID, FORK_START_FAILED, SNAPSHOT_FAILED, STATE_READ_FAILED, EXECUTION_CONFIGURATION_INVALID,
  EXECUTION_FAILED, RESTORE_FAILED, REPORT_INVALID, SIMULATION_TIMEOUT, SIMULATION_ABORTED, SIMULATOR_BUSY,
  SESSION_INVALID, INTERNAL_ERROR`.
- `SIMULATION_STAGES` (9): `validation, rpc, fork, snapshot, before_state, execution, after_state, restore, report`.
- `RETRYABLE_CODES` (internal): `RPC_UNAVAILABLE, FORK_START_FAILED, SIMULATION_TIMEOUT, SIMULATOR_BUSY`.
- `SimulatorErrorPayload` `{code, stage, message, retryable}`; `SimulatorErrorOptions` `{cause?, retryable?}`.
- `class SimulatorError extends Error` — `name='SimulatorError'`, `code`, `stage`, `retryable =
  options.retryable ?? RETRYABLE_CODES.has(code)`; `cause` set via `Error.cause`. `toPayload()` returns the four
  payload fields only (cause deliberately excluded).
- `toSimulatorError(error, fallbackStage)` — returns `error` unchanged if a `SimulatorError`, else
  `INTERNAL_ERROR` at `fallbackStage` with fixed message and original as `cause`. Not called inside the simulator
  itself (exported for consumers/tests).

### 4.3 index.ts

Barrel. Re-exports: all `execution-intent` schemas/types/functions; all `simulation-report` schemas/types and
`parseSimulationReport`; simulator types/errors; `simulator.service` classes/functions/types; request/report adapters
(`buildStateReadPlan`, `decodeErc20TransferData`, `parseIntentForSimulation`, `SIMULATION_NOTICES`,
`buildEoaSimulationReport`); chain-fork (`AnvilForkProcess`, `AnvilSnapshotIsolation`, `createSimulatorRpcClient`,
`findFreeLocalPort`, `parseSnapshotId`, `validateRpcChain` + types); state reader (`SimulatorStateReader`,
`classifyCode`, `sanitizeTokenDecimals`, `sanitizeTokenSymbol`, `stateReadClientFromPublicClient` + types); EOA
(`FAILURE_REASONS`, `classifyRejection`, `classifyRevert`, `EoaExecutor`, `decodeTransferLogs`,
`eoaExecutionClientFromViem`, `EoaSimulator`, `createEoaSimulatorFromViem`, `discoverUnnamedTokens`, `readBaseFee`,
`sameObservedState`, `EoaSimulationSession`, `cutIntent` + types); `ForkSessionPool` + types. It does **not**
re-export `transaction-request` or `execution-ticket`.

### 4.4 chain-fork.ts

**Constants:** `DEFAULT_TIMEOUT_MS=10_000`, `DEFAULT_RETRY_COUNT=2` (RPC client); `DEFAULT_HOST='127.0.0.1'`,
`DEFAULT_PORT=8545`, `DEFAULT_STARTUP_TIMEOUT_MS=30_000`, `DEFAULT_SHUTDOWN_TIMEOUT_MS=5_000`,
`DEFAULT_POLL_INTERVAL_MS=100` (Anvil).

**RPC client & chain validation**

| Function | Signature / behaviour | Errors |
|---|---|---|
| `validateRpcUrl` (internal) | `(value: string) => string` — parses with `URL`, requires `http:`/`https:`, returns `url.toString()` | `RPC_CONFIGURATION_INVALID`/`rpc` (invalid URL or scheme) |
| `createSimulatorRpcClient` | `(options: {rpcUrl, timeoutMs?, retryCount?}) => PublicClient`. viem `createPublicClient` with `cacheTime: 0` (snapshot/revert moves chain backwards) and `http(rpcUrl,{timeout,retryCount})`. No network I/O on construction. | `RPC_CONFIGURATION_INVALID` if timeout not positive safe int or retry negative/non-int |
| `validateRpcChain` | `(client: ChainIdClient, expectedChainId) => Promise<number>` — one `eth_chainId` call | `INVALID_INTENT`/`validation` if expected not positive safe int (no RPC made); `RPC_UNAVAILABLE`/`rpc` (retryable) if call throws; `CHAIN_MISMATCH`/`rpc` if different (message includes both chain IDs) |

Types: `SimulatorRpcClientOptions`, `ChainIdClient { getChainId() }`.

**Snapshot isolation**

- `AnvilSnapshotId` = `` `0x${string}` ``; `AnvilSnapshotClient { snapshot(): Promise<unknown>; revert({id}):
  Promise<boolean|void>; getBlockNumber(): Promise<bigint> }`.
- `class AnvilSnapshotIsolation(client)`
  - state: `#queue` (promise chain), `#usable = true`; getter `usable`.
  - `run<T>(operation, verifyRestored?) => Promise<T>` — appends `#runNow` to `#queue`; the queue swallows results so
    one failure never blocks the next. Operations on one instance are strictly serialized.
  - `#runNow` sequence: (1) if `!#usable` → `RESTORE_FAILED`/`restore` immediately (no RPC). (2)
    `getBlockNumber()` → `startingBlock`; `parseSnapshotId(await snapshot())`; any failure → `SNAPSHOT_FAILED`/
    `snapshot` (an existing `SNAPSHOT_FAILED` is rethrown as-is); operation is **not** run. (3) run operation,
    capturing error. (4) always: `revert({id})`; `false` result → failure; re-read block, must equal
    `startingBlock`; if `verifyRestored` given it must return `true`. Any restore failure sets `#usable=false` and
    throws `RESTORE_FAILED`/`restore` with `cause` = restore error, or `AggregateError([operationError,
    restoreError])` if both failed (restore failure takes precedence). (5) rethrow operation error, else return
    result.
- `parseSnapshotId(value: unknown)` — accepts strings matching `/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/` (no leading
  zeros, `0x` alone rejected); else `SNAPSHOT_FAILED`/`snapshot`.

**Managed Anvil process**

- Types: `AnvilForkState = 'idle'|'starting'|'ready'|'stopping'|'stopped'|'crashed'`; `AnvilForkOptions {anvilBin,
  forkUrl, chainId, host?: '127.0.0.1'|'localhost', port?, forkBlockNumber?: bigint, startupTimeoutMs?,
  shutdownTimeoutMs?, pollIntervalMs?}`; `AnvilForkInfo {rpcUrl, chainId, pid}`; `AnvilSpawn(command, args) =>
  ChildProcess`; `AnvilProbe(rpcUrl, expectedChainId) => Promise<void>`; `AnvilForkDependencies {spawn?, probe?}`;
  internal `NormalizedOptions`, `TerminalEvent = {kind:'exit',code,signal} | {kind:'error',error}`.
- Internal helpers: `invalidConfiguration(message, cause?)` throws `FORK_CONFIGURATION_INVALID`/`fork`;
  `positiveInteger(value, name)`; `normalizeOptions(options)` — non-blank `anvilBin`; `forkUrl` parseable and
  http/https; host must be loopback (`127.0.0.1`/`localhost`); `chainId` positive safe int; `forkBlockNumber >= 0n`;
  port positive int ≤ 65535; timeouts/poll positive ints; error messages never include the URL.
- `defaultSpawn(command, args)` — `child_process.spawn(command, args, {stdio:'ignore', env: process.env})`.
- `defaultProbe(rpcUrl, chainId)` — fresh RPC client (`retryCount:0`, `timeoutMs:1000`), `validateRpcChain` then
  `getBlockNumber()`.
- `delay(ms)` — `setTimeout` promise.
- `findFreeLocalPort(host='127.0.0.1') => Promise<number>` — `net.createServer().listen(0, host)`, reads the port,
  closes the server, resolves port; rejects on server error or if no port. Race acknowledged in comments (another
  process may grab it; caller retries).
- `class AnvilForkProcess(options, dependencies = {})` — constructor runs `normalizeOptions` (throws synchronously).
  - getters: `state`, `rpcUrl` = `http://${host}:${port}`.
  - `start(): Promise<AnvilForkInfo>` — if `ready` with child → returns info (idempotent). If `starting`/`stopping` →
    `FORK_START_FAILED`. Otherwise (also from `idle`/`stopped`/`crashed`): state `starting`; spawns
    `anvilBin --host H --port P --chain-id C --fork-url URL [--fork-block-number N]` (spawn throw → state `crashed`,
    `FORK_START_FAILED`); installs a `#terminal` promise resolved on child `exit` or `error`; a later terminal event
    while `ready` flips state to `crashed`. Then `#waitUntilReady()`; success → `ready`, returns
    `{rpcUrl, chainId, pid}`; failure → `#terminate()`, state `crashed`, rethrow (`SimulatorError` as is, others
    wrapped `FORK_START_FAILED`).
  - `stop(): Promise<void>` — no-op if no child or already `stopped`; else `stopping` → `#terminate()` → `stopped`.
  - `#arguments()` — the argv above. `#info(child)`.
  - `#waitUntilReady()` — loop until `deadline = now + startupTimeoutMs`: races one probe (mapped to
    `ready`/`not-ready`), the child terminal event, and a timer for the remaining time. `ready` → return;
    `timeout` → break; `exit` → `FORK_START_FAILED` "exited before becoming ready"; `error` → `FORK_START_FAILED`;
    `not-ready` → waits `pollIntervalMs` (or terminal) and retries. After loop → `FORK_START_FAILED` "did not become
    ready before the startup timeout". A hung probe is bounded by the startup timer.
  - `#startupError(message, cause?)` → `FORK_START_FAILED`/`fork`.
  - `#terminate()` — returns if no child/terminal or the child already has `exitCode`/`signalCode`; sends `SIGTERM`,
    waits `shutdownTimeoutMs`; if still alive sends `SIGKILL` and waits again (result ignored).
  - `#waitForExit(terminal, timeoutMs) => Promise<boolean>`.

### 4.5 request-adapter.ts

- `Erc20TransferData {recipient: Address; amount: bigint}`; `StateReadPlan {account; tokens: Address[];
  codeAddresses: Address[]}`.
- `parseIntentForSimulation(value: unknown): ExecutionIntent` — `parseExecutionIntent`; any zod error →
  `INVALID_INTENT`/`validation` with fixed message (zod issues only in `cause`, never in payload).
- `buildStateReadPlan(intent)` — lower-cases everything, deduplicates preserving first-seen order. `codeAddresses`
  starts with the account, then per step: native → `to`; ERC-20 → token `to` and decoded recipient. `tokens` = ERC-20
  token addresses.
- `decodeErc20TransferData(data)` — requires `/^0xa9059cbb[0-9a-fA-F]{128}$/` else `INVALID_INTENT`/`validation`.
  recipient = `0x` + `data.slice(34, 74)` (low 20 bytes of word 1, lower-cased); amount = `BigInt('0x' +
  data.slice(74, 138))`.
- Internal: `normalizeAddress` (lower-case), `addUnique`.

### 4.6 state-cache.ts

Constants: `SAFE_SYMBOL_PATTERN = /^[A-Za-z0-9.$_+\-]{1,11}$/`, `BYTECODE_PATTERN = /^0x(?:[0-9a-fA-F]{2})*$/`,
`DELEGATED_CODE_PATTERN = /^0xef0100[0-9a-fA-F]{40}$/` (EIP-7702 delegation designator).

| Type | Fields |
|---|---|
| `CodeKind` | `'none' \| 'contract' \| 'delegated'` |
| `ObservedTokenState` | `token`, `balance: bigint\|null` (null = unreadable), `symbol: string\|null`, `symbolHidden: boolean`, `decimals: number\|null` |
| `ObservedCode` | `address`, `kind` |
| `ObservedAccountState` | `blockNumber: bigint`, `account`, `nativeBalance: bigint`, `nonce: number`, `tokens[]`, `code[]` |
| `StateReadOptions` | `blockNumber?`, `stage?: 'before_state'\|'after_state'` (default before), `extraTokens?` |
| `StateReadClient` | `getBlockNumber`, `getBalance`, `getTransactionCount`, `getCode`, `readTokenBalance`, `readTokenSymbol`, `readTokenDecimals` (all block-pinned) |

- `stateReadClientFromPublicClient(client)` — adapts viem `PublicClient`; token reads are `readContract` with viem's
  `erc20Abi` (`balanceOf`, `symbol`, `decimals`) at `blockNumber`.
- `class SimulatorStateReader(client)`; `read(intent, options={})`:
  1. plan = `buildStateReadPlan`; tokens = plan tokens + lower-cased `extraTokens` not already present.
  2. block = `options.blockNumber ?? getBlockNumber()`; negative or failure → `STATE_READ_FAILED` at `stage`.
  3. In parallel at that block: native balance, nonce (`getTransactionCount`), every token via `#readToken`, and
     `classifyCode(getCode)` for every code address. Negative balance / unsafe or negative nonce → error. Any
     non-`SimulatorError` failure → `STATE_READ_FAILED` at `stage`.
  4. Returns `ObservedAccountState` with `account` lower-cased.
- `#readToken(token, account, block)` — `Promise.allSettled` of balance/symbol/decimals: balance must be a
  non-negative `bigint` else `null`; symbol via `sanitizeTokenSymbol`; `symbolHidden = true` iff the call returned a
  string that failed sanitisation; decimals via `sanitizeTokenDecimals`. Token read failures never throw.
- `classifyCode(code, stage='before_state')` — `undefined`/`'0x'` → `none`; not even-length hex →
  `STATE_READ_FAILED` at `stage`; matches delegation designator → `delegated`; else `contract`.
- `sanitizeTokenSymbol(value)` → string matching `SAFE_SYMBOL_PATTERN` or `null`.
- `sanitizeTokenDecimals(value)` → integer `number` in 0..255 or `null` (strings rejected).
- Internal `validUint`, `stateReadError(stage, cause)`.

### 4.7 report-adapter.ts

- `SIMULATION_NOTICES` (ordered; "may grow"): `state_not_restored, token_balance_unavailable,
  balance_changes_unexplained, eth_change_unexplained, token_not_contract, unexpected_token, unexpected_token_change,
  events_disagree_with_balance, recipient_receives_less, recipient_is_self, recipient_is_contract,
  recipient_is_delegated, duplicate_symbol, symbol_hidden`. Type `SimulationNotice`.
- `EoaSimulationReportInput {simulationId, intent, baseFeePerGas: bigint, before, after: ObservedAccountState,
  execution: EoaExecutionResult, stateRestored: boolean, durationMs: number}`.
- `buildEoaSimulationReport(input): SimulationReport` — pure; every failure becomes `REPORT_INVALID`/`report`.
  1. `validateInputShape`: before/after account = intent account (case-insensitive); `before.blockNumber <=
     after.blockNumber`; `baseFeePerGas >= 0`; `durationMs` non-negative safe int; execution step count = intent step
     count; step `index` = position+1 and `kind` matches intent.
  2. `buildStep` per step; `gas.estimated` = Σ `estimatedGasCost`, `gas.maximum` = Σ `maxGasCost`.
  3. `buildTokenBalances(before.tokens, after.tokens)` → balances + `complete`.
  4. `nativeExplained = (after.native − before.native) === expectedNativeChange(input)`.
  5. `factNotices = buildFactNotices(...)`; `balancesExplained = complete && nativeExplained && !unexpected_token &&
     !unexpected_token_change`.
  6. `failedStep` = first step with status `reverted`/`rejected`.
  7. Notice order: `state_not_restored` (if `!stateRestored`), `token_balance_unavailable` (if `!complete`),
     `balance_changes_unexplained` (if `!balancesExplained`), then remaining fact notices in `SIMULATION_NOTICES`
     order, deduplicated.
  8. Builds the object (`version:'1'`, `requestId` from intent, `intentHash = hashExecutionIntent(intent)`,
     `chain {chainId, blockNumber: before.blockNumber, baseFeePerGas}`, `account` = intent account,
     `outcome {allSucceeded: no failed step, failedStep: index|null}`, steps, gas, `accountState {native, tokens}`,
     notices, `checks {stateRestored, balanceChangesExplained}`, `durationMs`) and validates with
     `parseSimulationReport`.
- `buildStep(step)` — "mined" = `success|reverted`; mined steps must have `gasUsed`, `effectiveGasPrice`,
  `gasLimit`, `maxFeePerGas` else `REPORT_INVALID`. `estimatedGasCost = gasUsed × effectiveGasPrice`, `maxGasCost =
  gasLimit × maxFeePerGas` (0 for unmined); `maxGasCost < estimatedGasCost` → `REPORT_INVALID`. Output `{index, kind,
  status, reasonCode, gasUsed (0 if absent), estimatedGasCost, maxGasCost}` as decimal strings.
- `expectedNativeChange(input)` — Σ over steps: `−gasUsed×effectiveGasPrice` when both present (success or revert);
  additionally `−value` for **successful** `native_transfer` steps whose `to` ≠ account.
- `buildFactNotices(input, balances, nativeExplained)` — "balances are the truth; events only find tokens and show
  recipient-side effects":
  - Recipient per step (native `to` / decoded ERC-20 recipient): equals account → `recipient_is_self`; else code kind
    from `before.code`: `delegated` → `recipient_is_delegated`, `contract` → `recipient_is_contract`.
  - `duplicate_symbol` if two distinct token addresses in `balances` share a non-null symbol.
  - `symbol_hidden` if any before/after token has `symbolHidden`.
  - `token_not_contract` if any named ERC-20 token's `before.code` kind is `none`.
  - Per balance entry: token not named by any step → `unexpected_token`; named → expected change = Σ −amount over
    successful ERC-20 steps to that token whose recipient ≠ account; mismatch → `unexpected_token_change`.
    `eventsNet` (Transfer events from successful steps: +to account, −from account) ≠ change →
    `events_disagree_with_balance`.
  - For each successful ERC-20 step with ≥1 event from its token: Σ events to the step's recipient < amount →
    `recipient_receives_less`.
  - `!nativeExplained` → `eth_change_unexplained`.
- `buildTokenBalances` — order: before tokens, then after-only tokens. A token missing or `null` on either side →
  `complete=false` and omitted from `balances`. `symbol`/`decimals` via `stableMetadata` (null if both non-null and
  different, else after ?? before).
- `uniqueTokenMap` (duplicate token in one observed state → `REPORT_INVALID`), `stableMetadata`, `balance(before,
  after)` (negative → `REPORT_INVALID`), `normalizeAddress`, `reportInvalid(message)`.

### 4.8 session-pool.ts

Types: `ForkSession {stepCount; runStep(i); markClosed?()}`; `SessionForkRuntime {pid; port; openSession(intent):
Promise<ForkSession>; close()}`; `SessionPoolEvent` = `session_opened{pid,port}` | `session_closed{reason:
closed|step_timeout|session_timeout|shutdown}` | `start_failed{code}` | `start_failures_limit_reached` | `busy`;
`SessionPoolOptions {maxSessions, acquireTimeoutMs, stepTimeoutMs, sessionTimeoutMs, maxStartFailures,
startFailureWindowMs, now?, onEvent?}`; `SessionPoolStatus {activeSessions, waiting, recentStartFailures, closed}`;
internal `Waiter {resolve, reject, timer}`, `CloseReason`.

`class ForkSessionPool implements SessionSimulator`
- constructor — `maxSessions, acquireTimeoutMs, stepTimeoutMs, sessionTimeoutMs, startFailureWindowMs` must be
  positive safe ints else `FORK_CONFIGURATION_INVALID`/`fork` (`maxStartFailures` not validated).
- state: `#active: Set<PooledSession>`, `#pids: Set<number>`, `#waiters[]` (FIFO), `#slotsInUse`,
  `#startFailures: number[]` (timestamps), `#closed`.
- `status()`; `pids()` — copies of live fork PIDs.
- `openSession(value)`:
  1. closed → `SIMULATION_ABORTED`. 2. `parseIntentForSimulation`; non-`eoa` → `INVALID_INTENT` (before any process).
  3. recent start failures ≥ `maxStartFailures` → event `start_failures_limit_reached`, `FORK_START_FAILED`
     (retryable). 4. `#acquireSlot()`. 5. `#startRuntime()`; failure → release slot, record timestamp, event
     `start_failed{code}`, throw (`SimulatorError` as is, else `FORK_START_FAILED`). 6. track pid. 7.
     `runtime.openSession(intent)` under `withTimeout(stepTimeoutMs)` (timeout → `SIMULATION_TIMEOUT`/`fork`),
     with `#assertOpen()` before and after. 8. wrap in `PooledSession` (frozen `fork {pid, port}`), add to `#active`,
     event `session_opened`. Any failure in 6–8 → destroy runtime (`close()` errors swallowed, pid removed), release
     slot, rethrow.
- `close()` — idempotent; marks closed, rejects all waiters with `SIMULATION_ABORTED`, destroys every active session
  with reason `shutdown`.
- `#acquireSlot()` — free slot → increment; else queue a waiter with `acquireTimeoutMs` timer → event `busy` and
  `SIMULATOR_BUSY`/`fork` (retryable). `#releaseSlot()` hands the slot directly to the next waiter, otherwise
  decrements (floored at 0). `#recentStartFailures()` filters by `now − startFailureWindowMs`.

`class PooledSession implements SimulationSession` (internal)
- constructor arms a `sessionTimeoutMs` lifetime timer (`unref()`ed) → `destroy('session_timeout')`; `#ended` is a
  never-resolving promise rejected on destroy.
- `stepCount`, `fork` getters.
- `runStep(i)` — destroyed → ended error. Races inner `runStep` with `#ended` under `withTimeout(stepTimeoutMs)`;
  timeout → `destroy('step_timeout')` and `SIMULATION_TIMEOUT`/`execution`. If the session was destroyed during the
  step and the error is not a timeout, throws the ended error instead. Inner promise rejection is swallowed.
- `close()` = `destroy('closed')`. `destroy(reason)` — memoised: records reason, clears lifetime, calls
  `inner.markClosed?.()`, rejects `#ended`, runs pool callback (remove from active, close runtime, release slot,
  event `session_closed{reason}`).
- `#endedError(reason)`: `session_timeout` → `SIMULATION_TIMEOUT`/`execution` "session expired"; `shutdown` →
  `SIMULATION_ABORTED`; otherwise `SESSION_INVALID`/`validation` "session is closed".
- Module helpers: `aborted()` → `SIMULATION_ABORTED`/`fork`; `withTimeout(op, ms, timeoutError, onTimeout?)`.

### 4.9 simulator.service.ts

Types: `AccountSimulators {eoa: Simulator}`; `SimulatorRuntimeClientOptions {rpcUrl, timeoutMs, retryCount}`;
`SimulatorStatus {state: idle|starting|ready|failed|closed, recentRestarts, pid}`; `SimulatorContainer {simulator,
sessions, rpcUrl, status(), sessionStatus(), close()}`; `SimulatorRuntime {simulator, rpcUrl, pid, isHealthy(),
close()}`; `SimulatorSupervisorEvent` = `started{pid,restart}` | `start_failed{code}` | `discarded{reason:
timeout|restore_failed|unhealthy}` | `restart_limit_reached`; `SupervisedSimulatorOptions {timeoutMs, maxRestarts,
restartWindowMs, restartBackoffMs, now?, sleep?, onEvent?}`. Constants `MAX_RESTART_BACKOFF_MS=30_000`,
`SESSION_FORK_START_ATTEMPTS=2`.

- `class SimulatorService(simulators)` — `simulate(value)`: `parseIntentForSimulation`; `eoa` → `simulators.eoa`;
  `simple`/`kernel` → `INVALID_INTENT` "Smart-account simulation is not available yet."
- `class SupervisedSimulator(startRuntime, options)` — owns one runtime at a time.
  - `start()` = `#acquire()` (eager first fork). `rpcUrl` getter. `status()` — `closed` > `starting` > `ready`
    (runtime healthy) > `failed` (last start failed) > `idle`.
  - `simulate(value)` — closed → `SIMULATION_ABORTED`/`fork`; validate intent **before** touching the fork;
    `#acquire()`; run under `#withTimeout`; on `RESTORE_FAILED` discards the runtime (`restore_failed`); rethrows.
  - `close()` — idempotent; waits for an in-flight start, discards runtime, awaits the close chain.
  - `#acquire()` — healthy runtime → reuse; in-flight start → share it (concurrent callers share one restart);
    unhealthy runtime → discard (`unhealthy`) and `#startNew()`.
  - `#startNew()` — every start after the first is a restart: if restarts in window ≥ `maxRestarts` →
    `restart_limit_reached`, `FORK_START_FAILED` (retryable) without starting; else records timestamp and sleeps
    `min(restartBackoffMs × 2^recent, 30_000)` (skipped if 0). Then awaits `#closing` (previous fork must free its
    port), re-checks closed, calls `startRuntime()`; if closed meanwhile, closes it and throws `SIMULATION_ABORTED`.
    Success → event `started`; failure → `#lastStartFailed=true`, event `start_failed{code}`, throws
    (`FORK_START_FAILED` wrapper for non-SimulatorErrors).
  - `#discard(runtime, reason)` — only if current; clears `#runtime`, emits `discarded` (if reason), chains
    `runtime.close()` onto `#closing` (errors swallowed).
  - `#recentRestarts()`; `#withTimeout(runtime, op)` — after `timeoutMs` discards the runtime (`timeout`) and rejects
    `SIMULATION_TIMEOUT`/`execution`. The timer starts after `#acquire()` resolves, so it covers the snapshot-queue
    wait plus the run, not fork startup.
- `createSimulatorViemClients({rpcUrl, timeoutMs, retryCount}) => ViemEoaClients` — `publicClient` via
  `createSimulatorRpcClient`; `testClient` (`mode:'anvil'`, `cacheTime:0`); `walletClient` (`cacheTime:0`), all on
  `http(rpcUrl)`.
- `startSimulatorRuntime(simulatorConfig & {forkUrl, chainId})` — `AnvilForkProcess` on configured host/port/block;
  `start()`; builds clients (`rpcTimeoutMs`, `rpcRetryCount`) and `createEoaSimulatorFromViem` with receipt
  timeouts; returns `{simulator: new SimulatorService({eoa}), rpcUrl, pid, isHealthy: () => fork.state === 'ready',
  close: () => fork.stop()}`. Any wiring error stops the fork and rethrows.
- `startSessionRuntime(simulatorConfig & {forkUrl, chainId}) => SessionForkRuntime` — up to 2 attempts: each picks
  `findFreeLocalPort(host)` and starts a fresh `AnvilForkProcess` (same block/timeouts; `SIMULATOR_PORT` ignored);
  second failure rethrows. Builds clients and dependencies `{stateReader, executor (EoaExecutor), chainClient
  {getChainId, getBlock}}`; returns `{pid, port, openSession: intent => EoaSimulationSession.open(intent, deps),
  close: () => fork.stop()}`. A failed attempt's fork is left to `start()`'s own termination.
- `createSimulatorContainer(config, logger)` — requires `simulator.enabled` and `forkUrl`/`chainId` else
  `FORK_CONFIGURATION_INVALID`/`fork`. Builds a `SupervisedSimulator` (`startSimulatorRuntime`) and a
  `ForkSessionPool` (`startSessionRuntime`; `maxSessions`, `acquireTimeoutMs=sessionWaitMs`,
  `stepTimeoutMs=timeoutMs`, `sessionTimeoutMs`, `maxStartFailures=max(1, maxRestarts)`,
  `startFailureWindowMs=restartWindowMs`). Logger child `{module:'simulator.runtime'}`; events logged with codes /
  pid / port only (`started` info, sessions open/close debug, others warn). Registers `process.once('exit')` that
  `SIGKILL`s every pool PID. Eagerly `supervisor.start()`; on failure removes the listener, closes the pool and
  rethrows. `close()` closes both, removes listener, logs "transaction simulator stopped".

### 4.10 eoa/eoa-executor.ts

Constants: `DEFAULT_RECEIPT_TIMEOUT_MS=60_000`, `DEFAULT_RECEIPT_POLL_INTERVAL_MS=50`.

| Type | Fields |
|---|---|
| `EoaStepStatus` | `success \| reverted \| rejected \| not_run` |
| `EoaStepReasonCode` | `FailureReason` |
| `EoaLog` | `address, topics[], data` |
| `TokenTransfer` | `token, from, to, value: bigint` (lower-cased addresses) |
| `EoaStepExecution` | `index, kind, status, reasonCode\|null, txHash?, gasUsed?, effectiveGasPrice?, gasLimit?, maxFeePerGas?, maxPriorityFeePerGas?, transfers?, durationMs` |
| `EoaExecutionResult` | `steps[]` |
| `EoaTransactionRequest` | `account, to, value: bigint, data?, gas?, maxFeePerGas?, maxPriorityFeePerGas?, nonce: number` |
| `EoaReceipt` | `status, blockNumber, gasUsed, effectiveGasPrice, logs[]` |
| `EoaTransactionDetails` | `gas, maxFeePerGas\|null, maxPriorityFeePerGas\|null, gasPrice\|null` |
| `EoaExecutionClient` | `impersonateAccount, stopImpersonatingAccount, getAutomine, getPendingNonce, sendTransaction, mineBlock, getTransactionReceipt (null if not found), getTransaction, dropTransaction, replayCall(request, block)` |
| `EoaExecutorOptions` | `receiptTimeoutMs?, receiptPollIntervalMs?` |
| `ViemEoaClients` | `publicClient, testClient<'anvil'>, walletClient` |

- `eoaExecutionClientFromViem(clients)` — maps to viem: test client `impersonateAccount`/`stopImpersonatingAccount`/
  `getAutomine`/`mine({blocks:1})`/`dropTransaction`; public `getTransactionCount({blockTag:'pending'})`,
  `getTransactionReceipt` (viem `TransactionReceiptNotFoundError` → `null`), `getTransaction`, `call` (replay at
  `blockNumber`, with data/gas if present, no fee fields); wallet `sendTransaction({...request, chain: null})` (JSON-RPC
  account = impersonated address).
- `class EoaExecutor(client, options)` — receipt timeout/poll must be positive ints else
  `EXECUTION_CONFIGURATION_INVALID`/`execution`.
  - `execute(intent)` — inside `#impersonating`, runs `#executeSteps` over all steps.
  - `executeStep(intent, stepIndex)` — 1-based; non-safe-int or missing step → `INVALID_INTENT` before touching
    the fork; runs one step inside `#impersonating`, adds `durationMs`. Caller guarantees ordering.
  - `#impersonating(intent, op)` — non-`eoa` → `INVALID_INTENT`; reads automine, impersonates lower-cased account,
    runs `op(account, automine)`; always stops impersonation if started (failure → `EXECUTION_FAILED` with
    aggregate cause). Non-`SimulatorError` failures → `EXECUTION_FAILED`/`execution`.
  - `#executeSteps` — sequential; after the first non-`success` step, later steps become `not_run`
    (`durationMs: 0`).
  - `#executeStep(account, step, index, automine)`:
    1. `expectedNonce = getPendingNonce(account)`; `parseRequestedNonce(step.nonce)`: > `MAX_SAFE_INTEGER` →
       rejected `nonce_out_of_range`; present and ≠ expected → rejected `nonce_mismatch` (nothing sent).
    2. `buildTransactionRequest` (lower-cased `to`, `value`, nonce, optional `gas`, fees → `maxFeePerGas`/
       `maxPriorityFeePerGas`; `data` only for ERC-20).
    3. `sendTransaction`; throw → rejected with `classifyRejection(error, kind)` (error text discarded).
    4. If automine off → `mineBlock()`. `#waitForReceipt`; none within timeout → `dropTransaction` (errors ignored),
       rejected `receipt_timeout` with `txHash`.
    5. `getTransaction(hash)`; `maxFeePerGas = tx.maxFeePerGas ?? tx.gasPrice`, priority likewise.
    6. Reverted → `#revertReason`; success → `reasonCode null`, `transfers = decodeTransferLogs(logs)` (empty for
       reverts).
  - `#revertReason(request, kind, block)` — block 0 → `out_of_gas_or_unknown`; else `replayCall(request, block−1)`;
    no throw → `classifyRevert(undefined)` (= `out_of_gas_or_unknown`); throw → `classifyRevert(error, kind)`.
  - `#waitForReceipt(hash)` — polls until deadline; returns `null` on timeout.
- `decodeTransferLogs(logs)` — viem `parseEventLogs({abi: erc20Abi, eventName:'Transfer', strict: true})`; lookalike
  logs (wrong indexed count, malformed data) are skipped; outputs lower-cased `TokenTransfer`s.
- Internal: `buildTransactionRequest`, `parseRequestedNonce`, `failedStep(index, kind, reason)` (status
  `rejected`), `notRunStep`, `positiveInteger`, `delay`.

### 4.11 eoa/eoa-simulator.ts

Interfaces: `EoaSimulationIsolation {run(op, verify?)}`; `EoaSimulationStateReader {read(intent, options?)}`;
`EoaSimulationExecutor {execute(intent)}`; `EoaSimulationChainClient extends ChainIdClient {getBlock({blockNumber}):
{baseFeePerGas: bigint|null}}`; `EoaSimulatorDependencies {isolation, stateReader, executor, chainClient}`;
`EoaSimulatorOptions {executor?, simulationIdFactory?, now?}`; internal `EoaSimulationFacts`.

- `class EoaSimulator(deps, {simulationIdFactory?, now?})` — default id `sim-${randomUUID()}`, default clock
  `performance.now()`.
  - `simulate(value)`:
    1. `parseIntentForSimulation`; non-`eoa` → `INVALID_INTENT` (no chain call).
    2. `validateRpcChain(chainClient, intent.chainId)` (outside the snapshot).
    3. `isolation.run(op, verify)` where `op`: read before-state (`before_state`, latest block = pinned block);
       `readBaseFee(pinned)`; `executor.execute(intent)`; `extraTokens = discoverUnnamedTokens(...)`; if any,
       re-read before-state at the pinned block with them; read after-state (`after_state`, latest, + extras).
       `verify`: if no before-state was captured → `true`; else re-read at the pinned block (stage `after_state`,
       + extras) and compare with `sameObservedState`.
    4. `buildEoaSimulationReport({..., stateRestored: true, durationMs: round(now − start)})`.
- `readBaseFee(chainClient, block)` — `getBlock`; `null` base fee → `0n`; negative or failure →
  `STATE_READ_FAILED`/`before_state`.
- `createEoaSimulatorFromViem(clients, options)` — snapshot client (`publicClient.getBlockNumber`, `testClient.
  snapshot/revert`) → `AnvilSnapshotIsolation`; `SimulatorStateReader`; `EoaExecutor(options.executor)`; chain client.
- `discoverUnnamedTokens(intent, execution)` — tokens in step `transfers` where `from` or `to` is the account and no
  ERC-20 step names the token; deduplicated, lower-cased, first-seen order.
- `sameObservedState(expected, actual)` — equal block, account (case-insensitive), native balance, nonce, and
  token→balance and address→code-kind maps (order-independent).

### 4.12 eoa/eoa-session.ts

Interfaces: `EoaSessionStepExecutor {executeStep(intent, stepIndex)}`; `EoaSessionDependencies {stateReader, executor,
chainClient}`; `EoaSessionOptions {simulationIdFactory?, now?}`; internal `SessionState = open|stopped|broken|closed`.

- `class EoaSimulationSession` (private constructor).
  - `static open(value, deps, options)` — validate intent, EOA only (`INVALID_INTENT`), `validateRpcChain`,
    read initial state (pins start block), `readBaseFee`. Runs no transaction.
  - `stepCount` getter; `markClosed()` → state `closed`.
  - `runStep(i)` — `#assertCanRun`; sets `#running`; `executor.executeStep(fullIntent, i)` (executor always sees
    the full intent); result index/kind must match → else `REPORT_INVALID`; push result; `cut = cutIntent(intent,
    i)`; extras from `discoverUnnamedTokens(cut, allResults)`; before = read(cut) at initial pinned block; after =
    read(cut) at latest; `buildEoaSimulationReport` with `baseFeePerGas` from open, `stateRestored: true` (fork is
    private). Non-success step → state `stopped`. Any thrown error → state `broken`.
  - `#assertCanRun(i)` — `SESSION_INVALID`/`validation` if a step is running, closed, broken, stopped, or `i ≠
    results.length + 1` / `i > stepCount`.
- `cutIntent(intent, n)` — `{...intent, steps: intent.steps.slice(0, n)}`.

### 4.13 eoa/failure-reasons.ts

- `FAILURE_REASONS` (12): `not_enough_eth, not_enough_tokens, nonce_mismatch, nonce_out_of_range, fee_too_low,
  gas_too_low, transfer_to_zero_address, token_refused, recipient_refused, node_refused, receipt_timeout,
  out_of_gas_or_unknown`. Type `FailureReason`.
- `classifyRejection(error, kind)` (refused before mining, no gas): first by viem type (`classifyViemError`: walks
  causes for `InsufficientFundsError` → `not_enough_eth`, `NonceTooLow/HighError` → `nonce_mismatch`,
  `FeeCapTooLowError` → `fee_too_low`, `IntrinsicGasTooLowError` → `gas_too_low`); then by lower-cased text:
  `insufficient funds|exceeds the balance of the account` → `not_enough_eth`; `nonce` → `nonce_mismatch`; `max fee
  per gas less than block base fee|fee cap|underpriced` → `fee_too_low`; `intrinsic gas|gas too low|amount of gas .*
  is too low` → `gas_too_low`; `revert` → `revertCategory`; else `node_refused`.
- `classifyRevert(replayError, kind)` (mined revert): `undefined` → `out_of_gas_or_unknown`; else `revertCategory`.
- `revertCategory(text, kind)` — empty → `out_of_gas_or_unknown`; `insufficient balance|exceeds balance|transfer
  amount exceeds` → `not_enough_tokens`; native transfer → `recipient_refused`; `zero address` →
  `transfer_to_zero_address`; else `token_refused`.
- `errorText(error)` — joins up to 8 levels of `cause` (`BaseError.shortMessage` + `details`, `Error.message`, or
  `String(x)`), whitespace-collapsed, lower-cased; used only for matching, never returned/stored/logged.

### 4.14 domain/execution-intent.ts

Patterns: address `/^0x[0-9a-fA-F]{40}$/`; uint `/^(0|[1-9][0-9]*)$/`; positive uint `/^[1-9][0-9]*$/`; ERC-20 data
`/^0xa9059cbb[0-9a-fA-F]{128}$/`.

| Schema | Fields / rules |
|---|---|
| `AddressSchema` | string, address pattern (mixed case allowed, no checksum check) |
| `UintStringSchema` / `PositiveUintStringSchema` | normalized decimal strings |
| `ExecutionAccountSchema` (strict) | `type: 'eoa'\|'simple'\|'kernel'`, `address` |
| `ExecutionFeesSchema` (strict) | `maxFeePerGas`, `maxPriorityFeePerGas` (uint); refine: priority ≤ max |
| optional step fields | `gas?` (positive uint), `fees?`, `nonce?` (uint) |
| `NativeTransferStepSchema` (strict) | `kind:'native_transfer'`, `to`, `value` (positive uint), `data: '0x'` |
| `Erc20TransferStepSchema` (strict) | `kind:'erc20_transfer'`, `to` (token contract), `value: '0'`, `data` (exact `transfer(address,uint256)` calldata) |
| `ExecutionStepSchema` | discriminated union on `kind` |
| `ExecutionIntentSchema` (strict) | `version:'1'`, `requestId` (1–100 chars), `chainId` (positive safe int), `account`, `steps` (1–10). Refines: nonce on all steps or none; nonces consecutive (+1) |
| `IntentHashSchema` | `/^0x[0-9a-f]{64}$/` (lower-case only) |

Types `ExecutionAccount, ExecutionFees, NativeTransferStep, Erc20TransferStep, ExecutionStep, ExecutionIntent,
IntentHash` (zod-inferred).

- `parseExecutionIntent(value)` — `ExecutionIntentSchema.parse` (throws `ZodError`).
- `canonicalizeExecutionIntent(value)` — re-parses, then `JSON.stringify({domain:'wallet-agent.execution-intent.v1',
  intent:{version, requestId, chainId, account:{type, address↓}, steps: canonicalStep[]}})` with fixed key order;
  addresses and `data` lower-cased.
- `canonicalStep(step)` (internal) — `{kind, to↓, value, data↓, gas?, fees?{maxFeePerGas, maxPriorityFeePerGas},
  nonce?}`, optional keys omitted when absent.
- `hashExecutionIntent(intent)` — `keccak256(stringToHex(canonical))` validated by `IntentHashSchema`. Binds
  requestId, chainId, account, step order, amounts, gas, fees, nonce; case-insensitive for addresses/data.

### 4.15 domain/simulation-report.ts

Patterns: signed int `/^(0|[1-9][0-9]*|-[1-9][0-9]*)$/`; reason code `/^[a-z][a-z0-9_]{0,63}$/`; symbol
`/^[A-Za-z0-9.$_+\-]{1,11}$/`.

| Schema (all strict) | Fields / refinements |
|---|---|
| `SignedIntStringSchema`, `SimulationReasonCodeSchema` | patterns above |
| `SimulatedChainSchema` | `chainId`, `blockNumber` (uint), `baseFeePerGas` (uint) |
| `SimulatedAccountSchema` | `type` enum, `address` |
| `SimulationOutcomeSchema` | `allSucceeded`, `failedStep: 1..10 \| null` |
| `SimulatedStepSchema` | `index 1..10`, `kind`, `status: success\|reverted\|rejected\|not_run`, `reasonCode\|null`, `gasUsed`, `estimatedGasCost`, `maxGasCost`. Refines: success ⇒ reasonCode null; reverted/rejected ⇒ reasonCode non-null; not_run ⇒ all gas fields `'0'` |
| `GasSummarySchema` | `estimated`, `maximum`; maximum ≥ estimated |
| `BalanceSchema` | `before`, `after` (uint), `change` (signed); change = after − before |
| `TokenBalanceSchema` | `token`, `symbol\|null`, `decimals 0..255\|null`, `before`, `after`, `change`; same arithmetic rule |
| `AccountStateSchema` | `native`, `entryPointDeposit?: Balance\|null`, `tokens[]` |
| `SimulationChecksSchema` | `stateRestored`, `balanceChangesExplained` |
| `SimulationReportSchema` | `version:'1'`, `simulationId` (1–128), `requestId` (1–100), `intentHash`, `chain`, `account`, `outcome`, `steps` (1–10), `gas`, `accountState`, `notices` (reason codes, unique), `checks`, `durationMs` (int ≥ 0). Refines: step indexes 1..n consecutive; `allSucceeded` ⇒ `failedStep` null and all steps success; otherwise `failedStep` = index of first reverted/rejected step (and one must exist); `gas.estimated`/`maximum` = sums of step values |

Types: `SimulatedChain, SimulatedAccount, SimulationOutcome, SimulatedStep, GasSummary, Balance, TokenBalance,
AccountState, SimulationChecks, SimulationReport`. `parseSimulationReport(value)` = `SimulationReportSchema.parse`.

### 4.16 domain/transaction-request.ts

- `TransactionRequestSchema` (strict): `stepIndex` int 1..10; `chainId` positive safe int; `from` (address — must
  sign); `to`; `value` (uint); `data` (`/^0x(?:[0-9a-fA-F]{2})*$/`); `gas?` (positive uint); `nonce?` (uint);
  `maxFeePerGas?`, `maxPriorityFeePerGas?` (uint). Refine: both fee fields present or both absent. Type
  `TransactionRequest`.
- `intentToTransactionRequests(intent)` — one request per step, in order: `{stepIndex: i+1, chainId, from:
  account.address, to, value, data, gas?, nonce?, maxFeePerGas?/maxPriorityFeePerGas? (from fees)}`; each parsed by
  the schema (throws `ZodError`). Kind-agnostic. Input assumed already validated. Addresses keep original case.
- `toRequest(intent, step, stepIndex)` (internal).

### 4.17 domain/execution-ticket.ts

- `EXECUTION_TICKET_STATUSES`: `awaiting_approval, approved, executing, succeeded, failed, rejected, expired`; type
  `ExecutionTicketStatus`.
- `TRANSITIONS` (internal):

| From | Allowed to |
|---|---|
| `awaiting_approval` | `approved`, `rejected`, `expired` |
| `approved` | `executing`, `rejected` |
| `executing` | `executing`, `succeeded`, `failed`, `rejected` |
| `succeeded` / `failed` / `rejected` / `expired` | — (terminal) |

- `EXPIRABLE` = `{awaiting_approval}`.
- `canTransition(from, to)`; `isTerminal(status)` (no outgoing transitions); `isExpired({status, expiresAt}, now)` =
  expirable status and `now >= expiresAt`; `isExecutionTicketStatus(value)` type guard.
- `interface ExecutionTicket` (HOST ONLY): `id` (orchestrator runId), `userId`, `sessionId`, `requestId`, `status`,
  `intentHash`, `chainId`, `account {type, address}`, `simulatedBlock: string|null` (fork block; a tx mined at or
  before it cannot belong to the ticket; null = legacy, not executable), `simulation: SimulationSummary|null`, `plan:
  StepPlan|null` (`keptSteps[i]` = proposal step number of request i+1; `droppedSteps`), `transactionRequests`,
  `stepCount`, `executedSteps`, `reasonCode: string|null`, `createdAt`, `updatedAt`, `expiresAt` (Unix ms).
- `ExecutionStepStatus = submitted|confirmed|reverted|mismatch`; `interface ExecutionStepRecord` (HOST ONLY):
  `ticketId`, `stepIndex`, `txHash` (lower-case; replacement hash if sped up), `status`, `blockNumber: string|null`,
  `nonce: number|null`, `reasonCode|null`, `createdAt`, `updatedAt`.

### 4.18 contracts/*.schema.json (JSON Schema 2020-12)

**transaction-request.schema.json** — `additionalProperties:false`; required `stepIndex, chainId, from, to, value,
data`. `stepIndex` int 1..10; `chainId` int 1..9007199254740991; `from`/`to` address; `value` uint; `data`
`^0x([0-9a-fA-F]{2})*$`; `gas` positiveUint; `nonce`, `maxFeePerGas`, `maxPriorityFeePerGas` uint;
`dependentRequired` pairs the two fee fields. **Matches zod** field-for-field.

**execution-intent.schema.json** — required `version` (const "1"), `requestId` (1–100), `chainId` (1..2^53−1),
`account` (`type` enum eoa/simple/kernel, `address`), `steps` (1–10, `oneOf` nativeTransfer/erc20Transfer). Step
defs mirror zod (`value` positiveUint / const "0", `data` const "0x" / transfer pattern, optional `gas`, `fees`,
`nonce`; `fees` requires both fields). **Differences from zod:** JSON lacks (a) `maxPriorityFeePerGas ≤
maxFeePerGas`, (b) nonce all-or-none, (c) consecutive nonces. `$defs.stepBase` is defined but never referenced.

**simulation-report.schema.json** — all objects `additionalProperties:false`; required top-level fields as in zod;
`notices` `uniqueItems`; `entryPointDeposit` optional `balance|null`; patterns identical. **Differences from zod:**
JSON cannot/does not express: step reasonCode/status consistency, not_run zero gas, `maximum ≥ estimated`, `change =
after − before`, consecutive step indexes, outcome/failedStep consistency, gas totals = step sums.

No test or code loads these JSON files for validation (grep finds only comments referencing them).

### 4.19 core/scripts/simulate.ts

`npm run sim -- [--steps] <intent.json>` (script `node --env-file-if-exists=.env --import tsx scripts/simulate.ts`).
- `print(value)` — pretty JSON to stdout.
- `oneShot(config, logger, intent)` — `createSimulatorContainer` (starts the shared fork **and** creates the pool),
  `container.simulator.simulate(intent)`; prints report → 0, or `{error: payload}` → 1 for `SimulatorError`
  (others rethrown); always `container.close()`.
- `stepByStep(...)` — checks enabled/forkUrl/chainId (`FORK_CONFIGURATION_INVALID`); its own `ForkSessionPool`
  (`maxSessions: 1`, other options as the container) recording `fork {port, pid}` on `session_opened`; runs steps
  1..stepCount, stopping after the first report with `allSucceeded=false`; prints `{fork, steps:[{step, report}],
  stoppedAtStep}` (+`error` on `SimulatorError`, exit 1); closes session and pool.
- `main()` — `loadConfig()`, logger to fd 2 (`service: 'simulator-cli'`); no path → usage error, exit 2; reads and
  `JSON.parse`s the file. Top-level: unhandled `SimulatorError` → `{error}` on stderr; others → "simulation CLI
  failed"; exit 1.

## 5. Protocols & data formats

### ExecutionIntent (fixture `native-transfer.json`)

```json
{
  "version": "1",
  "requestId": "example-native-transfer",
  "chainId": 31337,
  "account": { "type": "eoa", "address": "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" },
  "steps": [
    { "kind": "native_transfer", "to": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
      "value": "1000000000000000000", "data": "0x" }
  ]
}
```

ERC-20 step: `{"kind":"erc20_transfer","to":"<token>","value":"0","data":"0xa9059cbb<32-byte recipient><32-byte
amount>"}`; optional on any step: `"gas":"21000"`, `"fees":{"maxFeePerGas":"10","maxPriorityFeePerGas":"2"}`,
`"nonce":"7"`.

Canonical form and hash (computed from the code for the fixture above):

```
{"domain":"wallet-agent.execution-intent.v1","intent":{"version":"1","requestId":"example-native-transfer","chainId":31337,"account":{"type":"eoa","address":"0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266"},"steps":[{"kind":"native_transfer","to":"0x70997970c51812dc3a010c7d01b50e0d17dc79c8","value":"1000000000000000000","data":"0x"}]}}
intentHash = 0xb375940b225919bd55c819ea31ba1c96a3abc4432ed561b3ae75cd114282c563
```

### SimulationReport (shape; values illustrative)

```json
{
  "version": "1",
  "simulationId": "sim-1f6c…",
  "requestId": "example-second-step-fails",
  "intentHash": "0x…64 lower-case hex…",
  "chain": { "chainId": 31337, "blockNumber": "0", "baseFeePerGas": "1000000000" },
  "account": { "type": "eoa", "address": "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" },
  "outcome": { "allSucceeded": false, "failedStep": 2 },
  "steps": [
    { "index": 1, "kind": "native_transfer", "status": "success", "reasonCode": null,
      "gasUsed": "21000", "estimatedGasCost": "39375000000000", "maxGasCost": "…" },
    { "index": 2, "kind": "native_transfer", "status": "rejected", "reasonCode": "not_enough_eth",
      "gasUsed": "0", "estimatedGasCost": "0", "maxGasCost": "0" },
    { "index": 3, "kind": "native_transfer", "status": "not_run", "reasonCode": null,
      "gasUsed": "0", "estimatedGasCost": "0", "maxGasCost": "0" }
  ],
  "gas": { "estimated": "39375000000000", "maximum": "…" },
  "accountState": { "native": { "before": "…", "after": "…", "change": "-…" }, "tokens": [] },
  "notices": [],
  "checks": { "stateRestored": true, "balanceChangesExplained": true },
  "durationMs": 42
}
```

`chain.blockNumber` is the pinned before-state block (the steps run in later blocks). `tokens[]` entries:
`{token, symbol|null, decimals|null, before, after, change}`. `entryPointDeposit` is never emitted by the EOA path.

### TransactionRequest

```json
{ "stepIndex": 1, "chainId": 8453, "from": "0x1111…", "to": "0x2222…", "value": "1", "data": "0x",
  "gas": "21000", "nonce": "7", "maxFeePerGas": "30", "maxPriorityFeePerGas": "2" }
```

### Anvil / RPC usage

Spawn: `anvil --host 127.0.0.1|localhost --port <SIMULATOR_PORT | OS-picked> --chain-id <SIMULATOR_CHAIN_ID>
--fork-url <SIMULATOR_FORK_URL> [--fork-block-number <SIMULATOR_FORK_BLOCK>]`, `stdio: ignore`, inherits
`process.env`. Readiness probe: `eth_chainId` must equal configured chain, then `eth_blockNumber`. Calls made via viem
(public/wallet/test-anvil clients): chain ID, block number, `getBlock`, balance, transaction count (pinned and
`pending`), code, `eth_call` (ERC-20 `balanceOf`/`symbol`/`decimals` and revert replay), `eth_sendTransaction` from
the impersonated address, receipt/transaction lookup, and test-client snapshot, revert, impersonate/stop
impersonating, get-automine, mine one block, drop transaction.

### Environment variables (read in [config/env.ts](../../core/src/config/env.ts) → `AppConfig.simulator`)

| Variable | Default | Config key | Meaning |
|---|---|---|---|
| `SIMULATOR_ENABLED` | `false` | `enabled` | Master switch; when true, `FORK_URL` and `CHAIN_ID` are required (config error otherwise) |
| `SIMULATOR_ANVIL_BIN` | `anvil` | `anvilBin` | Anvil executable |
| `SIMULATOR_FORK_URL` | — | `forkUrl` | Upstream RPC to fork (http/https; may contain an API key) |
| `SIMULATOR_CHAIN_ID` | — | `chainId` | Expected chain ID (positive int); passed to Anvil and checked against intents |
| `SIMULATOR_FORK_BLOCK` | `latest` | `forkBlockNumber` | `latest` → undefined (newest block), else decimal → `bigint` |
| `SIMULATOR_HOST` | `127.0.0.1` | `host` | `127.0.0.1` or `localhost` only |
| `SIMULATOR_PORT` | `8545` | `port` | Shared (one-shot) fork port only; sessions use OS-picked ports |
| `SIMULATOR_STARTUP_TIMEOUT_MS` | `30000` | `startupTimeoutMs` | Anvil readiness deadline |
| `SIMULATOR_SHUTDOWN_TIMEOUT_MS` | `5000` | `shutdownTimeoutMs` | Wait after SIGTERM (and after SIGKILL) |
| `SIMULATOR_POLL_INTERVAL_MS` | `100` | `pollIntervalMs` | Readiness probe interval |
| `SIMULATOR_RPC_TIMEOUT_MS` | `10000` | `rpcTimeoutMs` | viem HTTP timeout to the fork |
| `SIMULATOR_RPC_RETRY_COUNT` | `0` | `rpcRetryCount` | viem HTTP retry count to the fork |
| `SIMULATOR_RECEIPT_TIMEOUT_MS` | `60000` | `receiptTimeoutMs` | Max wait for a step receipt |
| `SIMULATOR_RECEIPT_POLL_INTERVAL_MS` | `50` | `receiptPollIntervalMs` | Receipt poll interval |
| `SIMULATOR_TIMEOUT_MS` | `30000` | `timeoutMs` | One-shot overall timeout; per-step and session-open timeout in the pool |
| `SIMULATOR_MAX_RESTARTS` | `3` | `maxRestarts` | Supervisor restart cap per window (≥0); pool uses `max(1, n)` start failures |
| `SIMULATOR_RESTART_WINDOW_MS` | `300000` | `restartWindowMs` | Window for restart / start-failure counting |
| `SIMULATOR_RESTART_BACKOFF_MS` | `500` | `restartBackoffMs` | First restart delay, doubling, capped at 30 s (≥0) |
| `SIMULATOR_MAX_SESSIONS` | `4` | `maxSessions` | Max concurrent session forks |
| `SIMULATOR_SESSION_WAIT_MS` | `10000` | `sessionWaitMs` | Slot wait before `SIMULATOR_BUSY` |
| `SIMULATOR_SESSION_TIMEOUT_MS` | `120000` | `sessionTimeoutMs` | Total lifetime of one session fork |

Test-only: `RUN_SIMULATOR_E2E=1` enables integration tests (`npm run test:sim-e2e`); helpers also read
`SIMULATOR_ANVIL_BIN` directly from `process.env`.

## 6. Interactions with other modules

**Flow A — production: MCP `propose_transaction` / `simulate_transaction` → orchestrator → session pool**
1. [mcp/host_runtime.ts](../../core/src/mcp/host_runtime.ts) `lazyOrchestrator` builds, on first call, a
   `ForkSessionPool(() => startSessionRuntime({...config.simulator, forkUrl, chainId}), {maxSessions,
   acquireTimeoutMs: sessionWaitMs, stepTimeoutMs: timeoutMs, sessionTimeoutMs, maxStartFailures: max(1,
   maxRestarts), startFailureWindowMs: restartWindowMs})` and registers a `process.once('exit')` SIGKILL hook over
   `pids()`. Its resolver converts decimal-point `value` strings with `parseEther` and calls `parseExecutionIntent`.
   It does **not** use `createSimulatorContainer`.
2. Orchestrator `prepare()` (per step N): computes `cumulativeIntent` (steps 1..N) and `hashExecutionIntent`;
   on first use calls `simulator.openSession(resolved)` and checks `session.stepCount === steps.length`.
3. Pool validates intent, gets a slot, starts a fresh Anvil on a free port, `EoaSimulationSession.open` checks the
   chain and pins the start block.
4. `session.runStep(N)` → `EoaExecutor.executeStep` on the private fork → state reads → report for the cut intent.
5. Orchestrator verifies `report.intentHash === cumulativeHash`, stops on `outcome.allSucceeded !== true`; a
   `SimulatorError` becomes `simulation_failed` with `errorCode` (must be in `SIMULATOR_ERROR_CODES`) and
   `retryable`; non-SimulatorErrors become an internal failure.
6. Orchestrator calls `session.close()` (kills fork, frees slot) in `finally`; on success it builds
   `transactionRequests` with `intentToTransactionRequests(resolved)` for the `ExecutionTicket`.
7. Post-policy (`policy-engine.adapter.ts`) uses `decodeErc20TransferData` and report fields; repositories persist
   intents/reports (`orchestrator-runs`) and tickets (`execution-tickets`, using `canTransition`/`isExpired`/…).

**Flow B — one-shot (CLI / tests): `createSimulatorContainer`**
1. Validate config; build `SupervisedSimulator` + `ForkSessionPool`; register exit hook; eagerly start the shared
   fork on `SIMULATOR_PORT`.
2. `simulator.simulate(intent)` → validate → acquire healthy runtime (restart with backoff if needed) → timeout
   wrapper → `SimulatorService` → `EoaSimulator.simulate`.
3. `EoaSimulator`: chain check → `AnvilSnapshotIsolation.run` (snapshot → reads → execute all steps → extra-token
   reads → after-state) → revert + block check + full-state verify → report.
4. `RESTORE_FAILED` or timeout → runtime discarded; next call starts a new fork.

**Flow C — execution module** consumes `ExecutionTicket`/`ExecutionStepRecord` and `TransactionRequest` types, and
the ticket state machine helpers, without touching the simulator runtime.

## 7. Error model

All simulator failures are `SimulatorError {code, stage, message, retryable, cause}`; `toPayload()` omits `cause`.
Raw node/contract/revert text and URLs are never put in messages.

| Code | Stage(s) | Retryable | Raised by / when |
|---|---|---|---|
| `INVALID_INTENT` | validation | no | zod failure; non-EOA account; bad ERC-20 calldata; invalid expected chain ID; `executeStep` index out of range |
| `RPC_CONFIGURATION_INVALID` | rpc | no | `createSimulatorRpcClient` bad URL/scheme/timeout/retry |
| `RPC_UNAVAILABLE` | rpc | yes | `eth_chainId` failed in `validateRpcChain` |
| `CHAIN_MISMATCH` | rpc | no | fork chain ≠ `intent.chainId` |
| `FORK_CONFIGURATION_INVALID` | fork | no | bad Anvil options; bad pool options; simulator disabled / not configured |
| `FORK_START_FAILED` | fork | yes | spawn failure, exit before ready, startup timeout, start while starting/stopping; restart cap; pool start-failure cap |
| `SNAPSHOT_FAILED` | snapshot | no | snapshot RPC failure or invalid snapshot ID |
| `STATE_READ_FAILED` | before_state / after_state | no | balance/nonce/block/code read failures, invalid bytecode, base-fee read failure |
| `EXECUTION_CONFIGURATION_INVALID` | execution | no | non-positive receipt timeout/poll |
| `EXECUTION_FAILED` | execution | no | unexpected errors during execution; impersonation cleanup failure |
| `RESTORE_FAILED` | restore | no | revert rejected, block mismatch, state verify failed, or isolation already unusable |
| `REPORT_INVALID` | report | no | report input inconsistent or final zod parse failed; session step mismatch |
| `SIMULATION_TIMEOUT` | execution / fork | yes | supervisor overall timeout; pool open (`fork`) / step / session expiry (`execution`) |
| `SIMULATION_ABORTED` | fork | no | supervisor or pool closed |
| `SIMULATOR_BUSY` | fork | yes | no session slot within `acquireTimeoutMs` |
| `SESSION_INVALID` | validation | no | out-of-order/repeated step, step while running, after failure/break, closed session |
| `INTERNAL_ERROR` | any | no | only via `toSimulatorError` (not used internally) |

Step-level failures are **not** errors: they appear as step `status` `rejected`/`reverted` with a `FailureReason`
`reasonCode` (§4.13), and the report's `outcome`.

## 8. Tests

Unit (`core/test/unit/simulator/`, `core/test/unit/domain/`; run by `npm test`):

| File | Verifies |
|---|---|
| [runtime-config.test.ts](../../core/test/unit/simulator/runtime-config.test.ts) | Simulator off by default (container → `FORK_CONFIGURATION_INVALID`); enabled requires URL+chain; full parsed config defaults; rejects `file:` URL and port 65536; viem clients build without I/O |
| [simulator-contract.test.ts](../../core/test/unit/simulator/simulator-contract.test.ts) | `Simulator` interface shape; `toPayload()` hides cause; `toSimulatorError` wraps as non-retryable `INTERNAL_ERROR`, preserves existing errors and retry override |
| [simulator-service.test.ts](../../core/test/unit/simulator/simulator-service.test.ts) | Dispatch to EOA; `simple`/`kernel` and malformed input → `INVALID_INTENT` without leaking input |
| [rpc-client.test.ts](../../core/test/unit/simulator/rpc-client.test.ts) | RPC client config validation; chain match/mismatch; RPC failure → retryable `RPC_UNAVAILABLE` sanitized; invalid expected chain → no RPC |
| [intent-hash.test.ts](../../core/test/unit/simulator/intent-hash.test.ts) | Deterministic pinned hash value, domain string, case-insensitivity, binding of request/chain/amount/gas/fees/nonce/order |
| [execution-intent.test.ts](../../core/test/unit/simulator/execution-intent.test.ts) | Accepts ETH+ERC-20 plan; rejects bad calldata / ETH in ERC-20, unknown fields, non-consecutive nonces, partial fees, priority > max |
| [anvil-fork.test.ts](../../core/test/unit/simulator/anvil-fork.test.ts) | Spawn argv incl. fork block, probe retry, stop with SIGTERM; config rejection without secrets; startup timeout (also with hung probe); exit before ready; crash after ready; SIGKILL escalation |
| [snapshot-isolation.test.ts](../../core/test/unit/simulator/snapshot-isolation.test.ts) | Call order block→snapshot→op→revert→block; revert on op failure; serialization; snapshot ID validation; sanitized snapshot errors; revert false / block mismatch / verify false → unusable `RESTORE_FAILED`; restore failure wins with `AggregateError` |
| [supervised-simulator.test.ts](../../core/test/unit/simulator/supervised-simulator.test.ts) | Fork reuse; timeout discards and restarts (backoff 100); restore failure replaces fork; crash replacement; shared restart for concurrent callers; backoff 100/200/400, limit, window reset; start failure then recovery; malformed input starts nothing; close → `SIMULATION_ABORTED` |
| [session-pool.test.ts](../../core/test/unit/simulator/session-pool.test.ts) | One fork per session, pids/ports, idempotent close, `markClosed`; invalid/non-EOA rejected pre-start; slot wait then `SIMULATOR_BUSY`; step timeout kills fork; session expiry; open timeout; start-failure cap and window expiry; pool close aborts waiters/sessions; invalid options |
| [eoa-session.test.ts](../../core/test/unit/simulator/eoa-session.test.ts) | Open pins block, no tx; each step report = cut intent hash, before at start block, no replay; last hash = full intent; ordering rules; failed step stops; execution error breaks; concurrent step rejected; closed session; non-EOA / chain mismatch on open |
| [eoa-executor.test.ts](../../core/test/unit/simulator/eoa-executor.test.ts) | Request construction and sequential nonces; nonce mismatch / out-of-range; unknown send failure → `node_refused`; insufficient ETH; mined revert gas facts + replay at block−1 + no injected text; non-reproducing revert; manual mining; receipt timeout + drop; impersonation cleanup on failure; cleanup failure sanitized; non-EOA / bad config; `executeStep` single step and bounds |
| [eoa-simulator.test.ts](../../core/test/unit/simulator/eoa-simulator.test.ts) | Full pipeline (3 reads, revert, duration); null base fee → 0; restore mismatch → `RESTORE_FAILED`; chain mismatch before snapshot; base-fee failure still reverts; malformed/non-EOA before chain work; `sameObservedState` order-independence; discovered tokens read at pinned/after/restore |
| [failure-reasons.test.ts](../../core/test/unit/simulator/failure-reasons.test.ts) | Reasons are valid reason codes; text and typed viem error mapping; nested causes; revert categories; native → `recipient_refused`; hostile text always maps into the vocabulary |
| [state-cache.test.ts](../../core/test/unit/simulator/state-cache.test.ts) | Deduplicated read plan and calldata decode; all reads at one block; explicit block skips `getBlockNumber`; unreadable/untrusted token data → null + `symbolHidden`; critical read failure keeps stage; `classifyCode`; metadata sanitizers |
| [report-adapter.test.ts](../../core/test/unit/simulator/report-adapter.test.ts) | Valid report gas totals and balances; mined revert + not_run; unreadable token → incomplete; unexplained changes notice list; changing metadata → null; `stateRestored:false` notice; structural/gas-fact validation |
| [report-notices.test.ts](../../core/test/unit/simulator/report-notices.test.ts) | Notice sets for normal, Fee, Evil, Liar, Spam, duplicate symbol, BadSymbol, no-code token, recipient kinds, ETH drift; strict Transfer decoding; `discoverUnnamedTokens` |
| [simulation-report.test.ts](../../core/test/unit/simulator/simulation-report.test.ts) | Schema accepts success and fail+not_run; rejects outcome/gas inconsistency, raw message fields, unsafe symbols, bad balance math, duplicate notices, gas on not_run |
| [transaction-request.test.ts](../../core/test/unit/domain/transaction-request.test.ts) | One request per step in order; optional gas/nonce/fees only when fixed; JSON round-trip; schema rejects unknown fields/hex value/odd data/stepIndex 0 |

Integration (`core/test/integration/simulator/`; skipped unless `RUN_SIMULATOR_E2E=1`; need `anvil`):

| File | Verifies |
|---|---|
| [anvil.helpers.ts](../../core/test/integration/simulator/anvil.helpers.ts) | Helper: blank source Anvil (chain 31337, `--silent`) on a free port, readiness wait, stop; also used by execution integration tests |
| [eoa-simulator.integration.test.ts](../../core/test/integration/simulator/eoa-simulator.integration.test.ts) | Real native transfer simulated and restored; recovery after SIGKILL of the shared fork (`recentRestarts` = 1, same results) |
| [erc20.integration.test.ts](../../core/test/integration/simulator/erc20.integration.test.ts) | Deploys fixture tokens; normal token exact change + revert between runs; overdraft `not_enough_tokens`; Fee/Evil/Liar/Trap/Spam/BadSymbol behaviour; contract and EIP-7702 recipients; mixed 3-step plan with carried state |
| [session.integration.test.ts](../../core/test/integration/simulator/session.integration.test.ts) | Session step N report equals `simulate(cutIntent(N))` except id/duration; concurrent sessions on separate forks, isolated, processes dead after close |

Fixtures (`core/test/fixtures/simulator/`): `native-transfer.json` (1 ETH transfer), `second-step-fails.json` (3 steps;
step 2 sends 1,000,000 ETH), `tokens.json` (compiled bytecode for `BadSymbolToken, EvilToken, FeeToken, LiarToken,
SpamToken, TrapToken, TestEuro, TestToken`, solc 0.8.28), `contracts/TestToken.sol` (6-decimal mintable `TestToken`
"TUSD" with virtual `transfer`/`_move`; `TestEuro` "TEUR"), `contracts/BadTokens.sol` (`FeeToken` 1% to `0xdead`,
`EvilToken` +1 unit to sink, `LiarToken` event without move, `TrapToken` reverts with injection text, `SpamToken`
gifts 1 unit of another token, `BadSymbolToken` instruction-text symbol).

## 9. Notes & observations

- **`state-cache.ts` caches nothing**: it is a pinned-block state reader (`SimulatorStateReader`).
- **Production does not use `createSimulatorContainer` / `SupervisedSimulator`.** The MCP host builds its own
  `ForkSessionPool` via `startSessionRuntime`; the supervised one-shot path is exercised only by `scripts/simulate.ts`
  and integration tests (and re-exported by `container.ts`). In one-shot CLI mode the container also creates an
  unused session pool.
- **`state_not_restored` is unreachable in runtime paths**: `EoaSimulator` and `EoaSimulationSession` always pass
  `stateRestored: true` (a failed restore throws `RESTORE_FAILED` instead). Only direct calls (tests) produce it.
- **RPC retry default mismatch**: `createSimulatorRpcClient` defaults `retryCount` to 2, but `SIMULATOR_RPC_RETRY_COUNT`
  defaults to 0 and is always passed; the default 2 applies only to callers omitting it.
- `SIMULATOR_MAX_RESTARTS=0` is valid config: the supervisor then refuses every restart (first restart fails
  immediately), while the pool uses `max(1, 0)`.
- `ForkSessionPool` does not validate `maxStartFailures`.
- `startSessionRuntime` makes two Anvil attempts per pool start, so one pool `start_failed` can represent two failed
  spawns.
- `decodeErc20TransferData` takes the low 20 bytes of the address word and does not check that the upper 12 bytes are
  zero; the zod pattern also does not enforce this.
- `classifyRejection` maps any message containing `nonce` to `nonce_mismatch`.
- In session mode the base fee is read once at `open` and reused for every step's `chain.baseFeePerGas`.
- `SimulatorStatus.state` is `failed` only after a failed start or the restart cap; a healthy-then-crashed fork
  reports `idle` until the next call.
- The upstream fork URL (possibly containing an API key) is passed on Anvil's command line (`--fork-url`); it is not
  logged by this module, but argv is visible to local process listings. Anvil also inherits the full `process.env`.
- `toSimulatorError` and `INTERNAL_ERROR` are not used inside the simulator.
- **Type dependency inversion**: `domain/execution-ticket.ts` imports types from `orchestrator/` (`SimulationSummary`,
  `StepPlan`).
- **JSON Schema vs zod**: `transaction-request` matches; `execution-intent` lacks fee ordering and nonce
  all-or-none/consecutive rules and has an unused `$defs.stepBase`; `simulation-report` lacks all cross-field
  invariants (§4.18). Nothing validates against the JSON files at runtime or in tests.
- `IntentHashSchema` requires lower-case hex, `AddressSchema` accepts any case without checksum validation;
  `intentToTransactionRequests` keeps the intent's original address case.
- `docs/simulator.md` discrepancies (code is source of truth):
  - Lists a `simulator/smart-account/` folder; it does not exist.
  - The domain listing omits `transaction-request.ts` and `execution-ticket.ts`.
  - Presents `createSimulatorContainer(...).sessions` as what the orchestrator uses; production wiring is in
    `mcp/host_runtime.ts`, which builds its own `ForkSessionPool` (same options) and never starts the shared fork.
  - Its configuration table lists only the three session variables (the rest are deferred to `.env.example`, which
    matches env.ts defaults).
  - Its quoted `intentHash` for `native-transfer.json` matches the code's output (verified).

## 10. What is implemented now (since the 2026-11-30 revision)

- **Intent schema changes** (`domain/execution-intent.ts`): `steps` is `min(1)` with no maximum (the old 10-step bound is gone); step kinds are `native_transfer`, `erc20_transfer` and `contract_call`; each step may carry `dependsOn` (unique earlier positions only, `:87`), optional `call` annotations validated against calldata, `data` up to 20,000 characters, optional `nonce` (all steps or none, consecutive), `gas`, `fees`. `TransactionRequestSchema` carries `dependsOn` and has no step cap.
- **Ticket types** (`domain/execution-ticket.ts`): statuses add `partially_succeeded`; steps add `claiming`, `signing`, `skipped`; tickets add `executionMode`, `autopaySessionRef`, `progress`. See [execution.md](execution.md).
- **Session simulation** (`ForkSessionPool`, one private Anvil fork per preparation request) is what the orchestrator uses. `EoaSimulationSession.open` captures a root `evm_snapshot`, and each successful `runStep` captures a post-step checkpoint. On selective exclusion, `#checkEligible` calls `session.rewindTo(prefixLength, candidate)` to restore the longest valid prefix via `evm_revert`, invalidate descendant checkpoints, recreate the consumed checkpoint, truncate discarded results, and execute only the remaining suffix on the same Anvil process.
- **Report evidence used downstream:** per-step `maxGasCost` feeds parent-workflow gas limits; step balance changes feed `SimulationSummary` and the owner-visible simulation view; token Transfer logs feed notices.

## 11. Trust boundary

- The fork is local: Anvil is started with `--host` restricted by config schema to `127.0.0.1`/`localhost` (`SIMULATOR_HOST` enum, `config/env.ts:69`), on `SIMULATOR_PORT` (session pool uses free ports). Impersonation (`anvil_impersonateAccount`) is only possible on that private fork; the simulator has no key material and nothing it does is broadcast to the real chain.
- A simulation result is advisory: the chain is re-checked by the execution verifier on mined transactions (sender, to, value, data, nonce order, mined after the forked block) ([execution.md](execution.md)).
- Reports are validated by `SimulationReportSchema` cross-field invariants and bound to the intent hash, session ID and step index by the orchestrator before use; the model only sees a digest.
- Contract revert text is never forwarded: `failure-reasons.ts` maps errors into a fixed vocabulary (hostile text maps into the vocabulary).

## 12. Config / env (defaults)

`SIMULATOR_ENABLED` false; `SIMULATOR_ANVIL_BIN` `anvil`; `SIMULATOR_FORK_URL` (required when enabled, http/https); `SIMULATOR_CHAIN_ID` (required when enabled); `SIMULATOR_FORK_BLOCK` `latest`; `SIMULATOR_HOST` 127.0.0.1; `SIMULATOR_PORT` 8545; `SIMULATOR_STARTUP_TIMEOUT_MS` 30000; `SIMULATOR_SHUTDOWN_TIMEOUT_MS` 5000; `SIMULATOR_POLL_INTERVAL_MS` 100; `SIMULATOR_RPC_TIMEOUT_MS` 10000; `SIMULATOR_RPC_RETRY_COUNT` 0; `SIMULATOR_RECEIPT_TIMEOUT_MS` 60000; `SIMULATOR_RECEIPT_POLL_INTERVAL_MS` 50; `SIMULATOR_TIMEOUT_MS` 30000; `SIMULATOR_MAX_RESTARTS` 3; `SIMULATOR_RESTART_WINDOW_MS` 300000; `SIMULATOR_RESTART_BACKOFF_MS` 500; `SIMULATOR_MAX_SESSIONS` 4; `SIMULATOR_SESSION_WAIT_MS` 10000; `SIMULATOR_SESSION_TIMEOUT_MS` 120000 (`config/env.ts:64-84`). Only one chain (`SIMULATOR_CHAIN_ID`) is simulated per process; intents for other chains fail chain validation.

## 13. Known issues / limitations / pending work

1. **Anvil inherits the backend environment.** `defaultSpawn` uses `env: process.env` and `stdio: 'ignore'` (`chain-fork.ts:361-366`), so the child gets every secret in the backend/MCP environment. The `--fork-url` (often containing an RPC API key) is visible in the process argument list (`chain-fork.ts:473-479`).
2. **Single simulated chain per deployment** (`SIMULATOR_CHAIN_ID`), while policy `allowedChains`, swaps and execution RPCs (`RPC_URL_<id>`) are multi-chain; mismatched chains simply fail.
3. **Capacity and throughput.** `SIMULATOR_MAX_SESSIONS` 4 forks; waiters time out with `SIMULATOR_BUSY` after 10 s. With drop/replay each exclusion starts a new fork and re-runs the whole candidate, and cumulative reports grow quadratically; large unbounded batches are bounded only by session timeout (120 s) and the 1 MB stored-result column.
4. **No per-step snapshot rollback in use** (see §10); the pre-existing `SNAPSHOT` code path in `EoaSession` is exercised only by tests.
5. **Simulation uses an impersonated, unfunded-signature path**: nonce/gas/fees from the intent apply only if pinned; real wallets may choose different gas and nonce, so confirmed transactions can differ in cost from the report (maximum gas used for accounting).
6. **`simple`/`kernel` account types are rejected** by the simulator (`INVALID_INTENT`), while policy still lists them as valid.
7. **`SimulationReport` JSON size** is unbounded except by the DB column limit; no truncation.
8. **Fork block and state staleness.** The fork pins `latest` at session start; between review and wallet confirmation chain state can change. The verifier only ensures the mined block is after the forked block.
9. **`docs/simulator.md` is superseded** by this file.
