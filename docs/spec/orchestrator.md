# Orchestrator

## 1. Purpose & scope

The orchestrator runs one proposed transaction request (an `ExecutionIntent` of one or more steps; there is no fixed step cap since the unbounded-batch change) through the access layer:
resolve references → whole-prompt (pre-batch) policy → per step [access ∥ pre-policy] → simulate on one private fork →
integrity checks → post-policy. After that, either `prepare()` hands the checked, unsigned transactions to the user's
own wallet (`awaiting_signature`), or `run()` requests in-process approval and calls a wallet adapter. It returns two
things: an LLM-safe `result` (statuses, stable codes, step indexes, counts) and a host-only record (resolved values,
reports, decisions, raw error). The orchestrator has no database code. Its callers (MCP tools, CLI) store runs and
tickets. This document also covers the policy-engine adapter that connects `core/src/policy` to the orchestrator's
`PolicyEngine` port. The engine itself is in [policy.md](policy.md).

| File | Lines | Role |
|---|---|---|
| [index.ts](../../core/src/orchestrator/index.ts) | 38 | Public barrel: classes, sanitizers, types, digest/summary builders, re-exports `TransactionRequest*` from `domain` |
| [orchestrator.ts](../../core/src/orchestrator/orchestrator.ts) | 684 | `Orchestrator` class (`run`, `prepare`), the check pipeline, step dropping, handoff, approval/execute |
| [orchestrator.types.ts](../../core/src/orchestrator/orchestrator.types.ts) | 144 | `HostContext`, decisions, dependency ports (resolver, access, policy, simulator, approval, wallet) |
| [orchestrator.result.ts](../../core/src/orchestrator/orchestrator.result.ts) | 232 | `OrchestratorResult` union, host-only record, `ExecutionHandoff`/`StepPlan`/`DroppedStep`, sanitizers |
| [orchestrator.trace.ts](../../core/src/orchestrator/orchestrator.trace.ts) | 152 | `RunTracer`: structured log lines for one run |
| [simulation-digest.ts](../../core/src/orchestrator/simulation-digest.ts) | 54 | LLM-safe digest of the last simulation report |
| [simulation-summary.ts](../../core/src/orchestrator/simulation-summary.ts) | 148 | Host-only per-step summary built from cumulative reports |
| [adapters/policy-engine.adapter.ts](../../core/src/orchestrator/adapters/policy-engine.adapter.ts) | 229 | `createPolicyEngineAdapter`: steps → policy tasks, raw reason → code + fixed message |
| [transactions/intent-review.ts](../../core/src/transactions/intent-review.ts) | 83 | Types for the review workflow: `QueuedItem`, `ReferenceOrigin`, `AttemptSnapshot`, `IntentReview`, `TransactionWorkflow` port, `WorkflowContext` |
| [transactions/reviewed-execution.ts](../../core/src/transactions/reviewed-execution.ts) | 135 | `createReviewedExecution`: attempt lifecycle in `transaction_attempts` and publication of a stored simulation as a ticket |
| [transactions/workflow-limits.ts](../../core/src/transactions/workflow-limits.ts) | 58 | `enforceWorkflowLimits`: parent-request prompt/gas budget at publication |
| [core/scripts/orchestrate.ts](../../core/scripts/orchestrate.ts) | 294 | `npm run orchestrate`: development end-to-end CLI |
| [contracts/policy-decision.schema.json](../../contracts/policy-decision.schema.json) | 12 | JSON Schema "Policy Check Result v1" (`success`, `reason`). No code references it (§9) |
| [test/unit/orchestrator/fakes.ts](../../core/test/unit/orchestrator/fakes.ts) | 218 | Recording `Harness` for every dependency, secret sentinels, `reportFor` |
| [test/unit/orchestrator/orchestrator.test.ts](../../core/test/unit/orchestrator/orchestrator.test.ts) | 671 | 45 tests: order, concurrency, deny/throw paths, integrity, privacy, trace |
| [test/unit/orchestrator/prepare.test.ts](../../core/test/unit/orchestrator/prepare.test.ts) | 140 | 6 tests: `prepare()` handoff and digest |
| [test/unit/orchestrator/prepare-drop.test.ts](../../core/test/unit/orchestrator/prepare-drop.test.ts) | 186 | 9 tests: dropping steps that fail in simulation |
| [test/unit/orchestrator/policy-engine.adapter.test.ts](../../core/test/unit/orchestrator/policy-engine.adapter.test.ts) | 312 | 15 tests: adapter with the real policy engine |
| [test/unit/orchestrator/simulation-summary.test.ts](../../core/test/unit/orchestrator/simulation-summary.test.ts) | 95 | 4 tests: per-step summary arithmetic |
| [test/end-to-end/orchestrator/generate-policy-flow-cases.ts](../../core/test/end-to-end/orchestrator/generate-policy-flow-cases.ts) | 193 | Runs 6 cases (real policy, run repo) and writes `ORCHESTRATOR_FLOW_CASES.json` |
| [test/end-to-end/orchestrator/ORCHESTRATOR_FLOW_CASES.json](../../core/test/end-to-end/orchestrator/ORCHESTRATOR_FLOW_CASES.json) | 2131 | Generated output (structure in §8) |
| [test/fixtures/orchestrator/*](../../core/test/fixtures/orchestrator/) | 6 files | Example intents and local policy/phone-book for the CLI |

## 2. Architecture

```
            UnresolvedExecutionIntent + HostContext (trusted, from host)
                                │
         ┌──────────── Orchestrator.#start ──────────────┐  runId = newRunId(); RunTracer; hostOnly = {runId, requestId, steps:[]}
         │                      ▼                         │
         │  #check ── resolver.materializeExecutionIntent ─► parseExecutionIntent ─► deepFreeze
         │     │        integrity: requestId / chainId unchanged
         │     ├─ policyEngine.evaluatePreBatch? (once, all steps)        deny → pre_policy_denied(stepIndex:null)
         │     ▼
         │  prepare(): #checkEligible ──loop──► #checkSteps(candidate)
         │  run():     #checkSteps(resolved)            │ simulation_failed with failedStep & no errorCode,
         │                                              │ >1 step, no pinned nonces → drop step, re-check from scratch
         │  #checkSteps, for N = 1..steps (strictly sequential):
         │     a. Promise.allSettled[ accessLayer.checkStep(N) , policyEngine.evaluatePreSimulation(N) ]
         │     b. cumulative = {...resolved, steps[0..N)}; hash; pre-policy intentHash must match the full candidate if given
         │     c. simulator.openSession(resolved) (first use) → session.runStep(N)    ← one private fork per pass
         │     d. report.intentHash == hash(full candidate); session, account, chain and item indexes must match
         │     e. report.outcome.allSucceeded            false → simulation_failed
         │     f. Final step only: policyEngine.evaluatePostSimulation(N, cumulative, report)  deny → stop batch
         │     finally: buildSimulationSummary → hostOnly.simulation; session.close()
         │     batch post denial → post_policy_denied{failures: [final-report decision]}
         │                      ▼  Checked {resolved, reports, plan}
         │  prepare(): #handoff → hostOnly.handoff (intentHash, chainId, simulatedBlock, account,
         │                         transactionRequests, plan) → awaiting_signature{ticketId=runId, digest}
         │  run():     #approveAndExecute → approvalManager.requestApproval(full hash) → integrity approval_hash
         │                         → walletExecutionAdapter.execute → execution_succeeded / execution_failed
         └── trace.runFinished, trace.runOutput(result), [trace.runRawOutput(hostOnly) if logRaw] ──► {result, hostOnly}

 Caller (not orchestrator): recordPreparedRun / saveOrchestratorRun → simulation_results (+ execution refs)
```

## 3. Public surface & dependencies

### (a) Exports used by other modules

| Export | Used by |
|---|---|
| `createOrchestrator`, `Orchestrator` | [mcp/host_runtime.ts](../../core/src/mcp/host_runtime.ts) (`lazyOrchestrator`, `prepare` only), [scripts/orchestrate.ts](../../core/scripts/orchestrate.ts), tests |
| `createPolicyEngineAdapter` (adapter file, not via index) | host_runtime.ts, orchestrate.ts, e2e generator, adapter tests |
| `HostContext` | execution (`record-prepared-run.ts`, `execution.service.ts`, `execution-http.ts`), `http/ws/handlers/ticket.handlers.ts`, MCP tools (`propose_transaction`, `simulate_transaction`, `simulation_result`, `execution_status`, `execution_transactions`), repositories |
| `OrchestratorRun`, `OrchestratorResult`, `UnresolvedExecutionIntent` | MCP `propose_transaction.ts`, `simulate_transaction.ts`, `simulation_result.ts`; `repositories/orchestrator-runs`, `repositories/execution-tickets`, `execution/record-prepared-run.ts` |
| `HostOnlyRecord` | `repositories/orchestrator-runs` (`StoredHostRecord`) |
| `safeReasonCode` | `execution/execution.service.ts`, `repositories/execution-tickets`, `mcp_tools/execution_transactions.ts` |
| `StepPlan` (from `orchestrator.result.js`), `SimulationSummary` (from `simulation-summary.js`) | `domain/execution-ticket.ts`, `repositories/execution-tickets` |
| `buildSimulationDigest`, `buildSimulationSummary`, `safeCount`, `safeRequestId`, remaining types | exported; within `core/src` used only internally/tests |
| `TransactionRequestSchema`, `intentToTransactionRequests`, `TransactionRequest` | re-exported from `../domain/transaction-request.js` |

### (b) Imports from other modules

| From | What |
|---|---|
| `simulator/index.js` | `parseExecutionIntent`, `hashExecutionIntent`, `SimulatorError`, `SIMULATOR_ERROR_CODES`, `decodeErc20TransferData` (adapter), types `ExecutionIntent`, `IntentHash`, `SimulationReport`, `SimulatorErrorCode` |
| `domain/transaction-request.js` | `intentToTransactionRequests` (handoff) |
| `config/env.js` | `getConfig().orchestrator.logRaw` (default for `logRawOutput`) |
| `logger/logger.js` | `getLogger`, `Logger` |
| `repositories/orchestrator-runs/run-json.js` | `toJsonString` (raw trace serialization) |
| `repositories/policy-usage.repository.js` | `TransactionHistoryReader` type (adapter) |
| `policy/index.js` | `evaluatePrePolicy`, `evaluatePostPolicy`, `evaluateBatchLimits`, types (adapter) |
| `node:crypto` | `randomUUID` (default run id) |

## 4. Per-file reference

### 4.1 orchestrator.types.ts — dependency ports

| Type | Fields / signature |
|---|---|
| `HostContext` | `userId`, `walletId`, `sessionId`, `source` (all `string`). Comment: never taken from model arguments. |
| `UnresolvedExecutionIntent` | `requestId: string`, `chainId?: number`, `[field]: unknown`. Only the resolver reads the other fields. |
| `Decision` | `{allowed:true}` \| `{allowed:false, reasonCode, message?, policyId?}` |
| `PrePolicyDecision` | like `Decision`, but the allowed form may carry `intentHash?: IntentHash` (binds the decision to steps 1..N) |
| `StepInput` | `stepIndex` (1-based), `resolvedIntent: ExecutionIntent` |
| `PostPolicyInput` | `StepInput` + `cumulativeIntent` (steps 1..N) + `report: SimulationReport` (passed untouched) |
| `Resolver` | `materializeExecutionIntent(intent, context): Promise<ExecutionIntent>` |
| `AccessLayer` | `checkStep(input, context): Promise<Decision>` |
| `PolicyEngine` | `evaluatePreBatch?(intent, context): Promise<Decision>` (optional), `evaluatePreSimulation(input, ctx): Promise<PrePolicyDecision>`, `evaluatePostSimulation(input, ctx): Promise<Decision>` |
| `SimulationSessionPort` | `stepCount`, `fork?: {pid: number\|undefined, port}`, `runStep(stepIndex): Promise<SimulationReport>` (report covers 1..stepIndex), `rewindTo?(prefixLength, nextIntent): Promise<SimulationReport \| void>`, `close(): Promise<void>` (idempotent) |
| `SessionSimulatorPort` | `openSession(intent): Promise<SimulationSessionPort>`. The simulator's `ForkSessionPool` implements this. |
| `ApprovalRequest` | `resolvedIntent`, `intentHash` (full intent), `reports` (reports[N-1] covers 1..N) |
| `Approval` | `{approved:true, intentHash, approvalId}` \| `{approved:false, reasonCode}`. `GrantedApproval` = the approved form. |
| `ApprovalManager` | `requestApproval(request, context): Promise<Approval>` |
| `WalletResult` | `{ok:true, executedSteps}` \| `{ok:false, failedStep (1-based), executedSteps, reasonCode}` |
| `WalletExecutionAdapter` | `execute(resolvedIntent, approval: GrantedApproval, context): Promise<WalletResult>` |
| `OrchestratorDependencies` | `resolver`, `accessLayer`, `policyEngine`, `simulator`, `approvalManager`, `walletExecutionAdapter`, `logger?: Logger\|null` (undefined → `getLogger()`, null → off), `logRawOutput?: boolean` (default `ORCHESTRATOR_LOG_RAW`), `now?: () => number` (ms, durations only), `newRunId?: () => string` (default `randomUUID`) |

### 4.2 orchestrator.result.ts — results and records

**`OrchestratorStage`**: `'resolve' | 'access' | 'pre_policy' | 'simulate' | 'post_policy' | 'handoff' | 'approval' | 'execute'`.

**`IntegrityCheck`**: `'request_id'` (resolver changed the request id), `'chain_id'` (resolver changed the chain), `'pre_policy_hash'`,
`'report_hash'`, `'approval_hash'`.

**`OrchestratorResult`** (LLM-facing; every variant has `status`, `requestId`, `stage`):

| `status` | `stage` | Other fields |
|---|---|---|
| `access_denied` | `access` | `stepIndex: number`, `reasonCode` |
| `pre_policy_denied` | `pre_policy` | `stepIndex: number\|null` (null = pre-batch), `reasonCode`, `message?`, `policyId?` |
| `simulation_failed` | `simulate` | `stepIndex`, `failedStep: number\|null` (step failed), `errorCode: SimulatorErrorCode\|null` (simulator failed), `retryable` |
| `integrity_failed` | any stage | `stepIndex: number\|null`, `check: IntegrityCheck` |
| `post_policy_denied` | `post_policy` | `stepIndex` (final cumulative report), `reasonCode`, `message?`, `policyId?`, `failures: {stepIndex, reasonCode, message?, policyId?}[]` (one batch denial) |
| `awaiting_signature` | `handoff` | `ticketId` (= runId), `stepCount`, `droppedSteps: {stepIndex, reasonCode}[]`, `simulation: SimulationDigest` |
| `approval_rejected` | `approval` | `reasonCode` |
| `execution_succeeded` | `execute` | `executedSteps` |
| `execution_failed` | `execute` | `stepIndex: number\|null`, `executedSteps: number\|null`, `reasonCode` |
| `internal_error` | any stage | `stepIndex: number\|null` |

`OrchestratorStatus` = `OrchestratorResult['status']`.

**`HostStepRecord`** (mutable): `stepIndex`, `access?`, `prePolicy?`, `report?`, `postPolicy?`, `durationMs?`.

**`HostOnlyRecord`** (HOST ONLY): `runId`, `requestId`, `resolvedIntent?`, `preBatchPolicy?`, `fullIntentHash?`, `steps: HostStepRecord[]`,
`simulation?: SimulationSummary`, `handoff?: ExecutionHandoff`, `droppedSteps?: (DroppedStep & {report?})[]`, `approval?`, `wallet?`, `error?: unknown`.

**`DroppedStep`**: `stepIndex` (original numbering), `kind`, `reasonCode` (simulator step code or `step_failed`), `to`, `value`, `data`,
`simulated: {status, gasUsed, gasCost} | null`.

**`StepPlan`**: `originalStepCount`, `keptSteps: number[]` (`keptSteps[i]` = original number of request step i+1), `droppedSteps: DroppedStep[]`.

**`ExecutionHandoff`** (HOST ONLY): `intentHash` (full checked intent), `chainId`, `simulatedBlock` (decimal string), `account`,
`transactionRequests: TransactionRequest[]`, `plan: StepPlan`.

**`OrchestratorRun`**: `{ result: OrchestratorResult, hostOnly: HostOnlyRecord }`.

| Function | Behaviour |
|---|---|
| `safeReasonCode(value: unknown): string` | returns `value` if it matches `^[a-z][a-z0-9_]{0,63}$`, else `'invalid_reason_code'` |
| `safeRequestId(value: unknown): string` | returns `value` if it matches `^[A-Za-z0-9._:-]{1,100}$`, else `'invalid_request_id'` |
| `safeCount(value: unknown, max: number): number\|null` | safe integer in `[0, max]`, else `null` |

### 4.3 orchestrator.ts — `Orchestrator`

No `MAX_STEPS` constant any more (removed; the schema only requires `steps.min(1)`, `domain/execution-intent.ts:80`). Internal types: `RunScope` (requestId, hostOnly, trace, and the helpers `internal`, `integrity`,
`deny`, `traced`), `Checked` (`status:'checked'`, `resolved`, `reports`, `plan`), `CheckOptions {dropFailedSteps}`.

**`constructor(dependencies)`** stores the deps. The logger is `dependencies.logger` if it was given, otherwise `getLogger()`, and it is
wrapped with `.child({module:'orchestrator'})`. `null` disables logging. `logRaw = deps.logRawOutput ?? getConfig().orchestrator.logRaw`
(this reads the global config, which can throw `ConfigError` if config cannot load). `now` defaults to `performance.now()`.

**`run(intent, context): Promise<OrchestratorRun>`** calls `#start` with `dropFailedSteps:false`, finishing with `#approveAndExecute`.
Intended for in-process signers (server wallet, dev wallet).

**`prepare(intent, context): Promise<OrchestratorRun>`** calls `#start` with `dropFailedSteps:true`, finishing with `#handoff`. Never approves or signs.

**`#start(intent, context, options, finish)`**
- `requestId = safeRequestId(intent?.requestId)`, `runId = newRunId()`. Creates `hostOnly`, `RunTracer` and the scope, then logs `run started`.
- Calls `#check`. If it returns `Checked`, calls `finish`. Otherwise the stopping result is used.
- Any throw that escapes (described in the code as an orchestrator bug) sets `hostOnly.error` and returns `internal_error` with **`stage:'resolve'`**
  and `stepIndex:null`, whatever stage actually threw.
- Always logs `run finished` (status, stage, stepIndex unless null, durationMs) and then `run output (llm)` with the exact result. Logs the raw record if `logRaw`.
- Never throws.

**`#check(intent, context, scope, options)`**
1. Resolve span: `resolved = deepFreeze(parseExecutionIntent(await resolver.materializeExecutionIntent(intent, context)))`. A throw or invalid intent gives
   `internal_error('resolve', null)`. Sets `hostOnly.resolvedIntent`.
2. `resolved.requestId !== intent.requestId` (the raw, unsanitized id) gives `integrity_failed('resolve', null, 'request_id')`.
   `typeof intent.chainId === 'number' && resolved.chainId !== intent.chainId` gives `'chain_id'`.
3. If `policyEngine.evaluatePreBatch` exists, a `pre_policy` span with no step runs it once. A throw gives `internal_error('pre_policy', null)`.
   Stored in `hostOnly.preBatchPolicy`. `allowed !== true` gives `pre_policy_denied` with `stepIndex:null`, `reasonCode = safeReasonCode(decision.reasonCode)` and `policyMessage(decision)`.
4. Delegates to `#checkEligible` (prepare) or `#checkSteps` (run).

**`#checkSteps(resolved, context, scope)`**: strictly sequential loop over `stepIndex = 1..steps.length`:
- a. Pushes a `HostStepRecord`. Starts `access` and `pre_policy` spans. Runs `Promise.allSettled([traced(access), traced(pre)])`, so both always finish.
  - Access rejected: finish the pre span (allow or deny), then `internal_error('access', N)`.
  - Pre-policy rejected: finish the access span, then `internal_error('pre_policy', N)`.
  - Both values are recorded. `access.allowed !== true` gives `access_denied`. Access takes precedence when both deny, and the pre span is still finished.
  - Then `prePolicy.allowed !== true` gives `pre_policy_denied(N)` with `message`/`policyId`.
  - A malformed decision (e.g. `allowed:'yes'`) counts as a deny with code `invalid_reason_code`.
- b. `cumulativeIntent` describes the completed prefix for policy evaluation. Pre-policy and simulation reports bind to `hashExecutionIntent(candidate)`, while session and item-index validation binds each report to this attempt.
  If `prePolicy.intentHash` is defined and differs, the result is `integrity_failed('pre_policy', N, 'pre_policy_hash')` and nothing is simulated.
- c. `simulate` span. On first use: `session = await simulator.openSession(resolved)` (the full resolved intent), then `sessionOpened` is logged (forkPid/forkPort if known).
  `session.stepCount !== resolved.steps.length` gives `internal_error('simulate', N)`. Then `report = deepFreeze(await session.runStep(N))`.
  - A `SimulatorError` (also from `openSession`) sets `hostOnly.error` and returns `simulation_failed` with `failedStep:null`, `errorCode` (the error's code if it is in
    `SIMULATOR_ERROR_CODES`, else `'INTERNAL_ERROR'`) and `retryable: error.retryable === true`. Span decision is `error`.
  - Any other throw gives `internal_error('simulate', N)`.
- d. `report.intentHash !== fullIntentHash` gives `integrity_failed('simulate', N, 'report_hash')`. Post-policy is skipped.
- e. `report.outcome.allSucceeded !== true` gives `simulation_failed` with `failedStep = safeCount(outcome.failedStep, 10)`, `errorCode:null`, `retryable:false`.
  The span is a deny with reasonCode `step_failed`.
- f. On the final step only, a `post_policy` span calls `evaluatePostSimulation({stepIndex, resolvedIntent, cumulativeIntent, report})` with the full candidate and its final cumulative report.
  A throw gives `internal_error('post_policy', N)`. A deny sets `hostOnly.fullIntentHash` and returns `post_policy_denied`, retaining a one-entry `failures` array for compatibility.
  `stepIndex` identifies the final report, not an individually denied transaction. `step.durationMs` is set.
- `finally`: `buildSimulationSummary(reports, session?.fork)` is assigned to `hostOnly.simulation`. Errors are swallowed (the record keeps the raw reports).
  If a session exists, `session.close()` runs. A rejection is swallowed and the close is logged with decision `error`. The fork is always closed before approval or handoff.
- After the loop, returns `Checked` with the identity plan.
- A pre-policy, access or simulation failure stops the pass without running batch post-policy. Reduced candidates are checked only once all their remaining steps succeed.

**`#checkEligible(resolved, context, scope)`** (prepare only): loops over `#checkSteps(candidate)`.
- Only actual item failures are reducible; recipient type, self-transfers and earlier exclusions do not automatically disqualify later transactions. Reducible only for a simulation failure (`errorCode === null`) or an explicit per-item pre-policy denial (`transaction_limit_exceeded`, `unsupported_operation`), with an index in `[1, len]`, `len > 1` and no pinned nonce. A blocked recipient stops the entire request before simulation.
- Otherwise returns `originalNumbering(outcome, positions)`.
- On a drop: builds a `DroppedStep` from the candidate step and the last host step's report (`reasonCode = safeReasonCode(step.reasonCode)` if it is a string, else `step_failed`).
  Pushes it to `dropped` and to `hostOnly.droppedSteps` (with the report). `candidate = deepFreeze` of the candidate without that step, `kept` is filtered,
  and `stepDropped` is logged (original index, reasonCode, remaining). Then **clears `hostOnly.steps` and deletes `hostOnly.simulation`**, computes the longest unchanged executable prefix (`reusablePrefixLength`), rewinds the same private fork via `session.rewindTo(prefixLength, candidate)`, and executes only the remaining suffix (`#checkSteps` starting at `prefixLength + 1`). `#checkEligible` owns the `SimulationSessionPort` and closes it in its `finally` block on completion, failure, timeout, or cancellation.
- Access, chain/account-wide policy, invalid-policy data, aggregate denials, simulator errors and integrity failures are never dropped.
- Once the candidate passes, aggregate amount/spending limits run on the surviving subset. `run()` retains its all-or-none pre-batch check before simulation.
- Stores `plan = {originalStepCount, keptSteps, droppedSteps}` on the host record. Original outcomes retain exclusion reasons; executable indexes are assigned only after the surviving candidate passes every check. The final failed item is also recorded when no candidate remains.

**`#handoff(scope, checked)`**: `handoff` span.
- `intentHash = hash(resolved)` is set on `hostOnly.fullIntentHash`.
- `simulatedBlock = reports[0].chain.blockNumber` must match `^(0|[1-9][0-9]*)$`, else `internal_error('handoff', null)`.
- Builds a frozen `ExecutionHandoff` with `transactionRequests = intentToTransactionRequests(resolved)` (schema-validated in `domain`, can throw, which gives internal_error).
- `buildSimulationDigest(reports)`: null gives internal_error. Digest step indexes are remapped via `plan.keptSteps`.
- Sets `hostOnly.handoff` and returns `awaiting_signature` with `ticketId = hostOnly.runId`, `stepCount = transactionRequests.length` and `droppedSteps` (index + code only).

**`#approveAndExecute(scope, checked, context)`** (run only):
- `fullIntentHash = hash(resolved)`, then the `approval` span runs `requestApproval({resolvedIntent, intentHash, reports}, context)`.
  - A throw gives `internal_error('approval', null)`.
  - `approved !== true` gives `approval_rejected` (sanitized code).
  - `approval.intentHash !== fullIntentHash` gives `integrity_failed('approval', null, 'approval_hash')`.
- `execute` span runs `walletExecutionAdapter.execute(resolved, Object.freeze({...approval}), context)`.
  - A throw sets `hostOnly.error` and returns `execution_failed` with `stepIndex:null`, `executedSteps:null`, `reasonCode:'wallet_error'`.
  - `executedSteps = safeCount(wallet.executedSteps, stepCount)`. `ok && executedSteps === stepCount` gives `execution_succeeded`.
  - Otherwise `execution_failed`: `stepIndex = safeCount(failedStep)`, with 0 mapped to null. `reasonCode` is the sanitized wallet code, or `'incomplete_execution'` when `ok:true` but short.

**`createOrchestrator(deps)`** returns `new Orchestrator(deps)`.

Internal helpers:

| Helper | Behaviour |
|---|---|
| `toOriginalNumbering(result, kept)` | maps `stepIndex` (and `failedStep`, `failures[].stepIndex`) through `kept[i-1]`. Results without a numeric stepIndex are returned unchanged |
| `attempt(call)` | turns a synchronous throw into a rejection |
| `deepFreeze(value)` | recursive `Object.freeze` (skips already-frozen objects) |
| `policyMessage(value)` | copies `message` (non-empty string) and `policyId` (safe integer ≥ 0) only |
| `createScope(...)` | `internal` sets `hostOnly.error`, finishes the span as `error` and returns `internal_error`. `integrity` finishes the span as a deny with `integrity_<check>`. `deny` sanitizes `value.reasonCode` and finishes as a deny. `traced` finishes the span as `error` on a throw and rethrows |

### 4.4 orchestrator.trace.ts — `RunTracer`

`TraceDecision = 'allow'|'deny'|'error'`. `StageOutcome {decision, reasonCode?, errorCode?}`. `StageSpan.finish(outcome): number` is idempotent:
only the first call logs, and every call returns the duration.

| Method | Level / message | Fields (always `runId`, `requestId`) |
|---|---|---|
| `runStarted()` | info `run started` | — |
| `stage(stage, stepIndex?)` | debug `stage started`, then on finish info (warn if `error`) `stage finished` | `stage`, `stepIndex?`, `decision`, `reasonCode?`, `errorCode?`, `durationMs` |
| `sessionOpened({stepIndex, forkPid?, forkPort?, durationMs})` | info `simulation session opened` | `stage:'simulate'` |
| `stepDropped({stepIndex, reasonCode, remainingSteps})` | info `step dropped` | `stage:'simulate'` |
| `sessionClosed({durationMs, decision})` | info/warn `simulation session closed` | `stage:'simulate'` |
| `runFinished({status, stage, stepIndex, durationMs})` | info `run finished` | `stepIndex` omitted when null |
| `runOutput(result)` | info `run output (llm)` | `result` |
| `runRawOutput(hostOnly)` | warn `run output (raw, private)` | `raw = JSON.parse(toJsonString(hostOnly))`. On failure, `errorCode:'raw_output_unserializable'` |

Durations are `max(0, round(now() - start))`. Error messages, addresses and amounts are never logged, except in the raw line.

### 4.5 simulation-digest.ts

`SimulationDigest {allSucceeded, failedStep: number|null, balanceChangesExplained, notices: string[], steps: SimulationDigestStep[]}`.
`SimulationDigestStep {stepIndex, kind: 'native_transfer'|'erc20_transfer'|'unknown', status: 'success'|'reverted'|'rejected'|'not_run'|'unknown', reasonCode: string|null}`.

`buildSimulationDigest(reports): SimulationDigest | null` uses only the last report and returns null if `reports` is empty.
- Booleans count only when `=== true`. `failedStep` goes through `safeCount(..., 10)`.
- Notices go through `safeReasonCode`. Steps are capped at 10, and the index falls back to offset + 1.
- An unknown kind or status becomes `'unknown'`. The reason code is sanitized or null.

Internal `oneOf(allowed, value)`.

### 4.6 simulation-summary.ts

Types (HOST ONLY):
- `SimulationSummary {simulation: {chainId, blockNumber, forkPid|null, steps, allSucceeded, failedStep, balanceChangesExplained, notices}, steps: SimulationStepSummary[], total: {nativeChange, gasCost, maxGasCost, tokenChanges}}`
- `SimulationStepSummary {step, kind, status, reasonCode, gasUsed, gasCost (=estimatedGasCost), maxGasCost, nativeChange, tokenChanges}`
- `TokenChange {token, symbol, decimals, change}`

`buildSimulationSummary(reports, fork?)` returns null when `reports` is empty.
- For each `reports[i]`, the step's own record must be `report.steps[i]` with `index === i+1`, otherwise it throws `Error('reports are not in step order')`.
- `nativeChange = native.after(i) − native.after(i−1)`. For i = 0 it uses `native.before`.
- Totals come from the last report: `native.change`, `gas.estimated`, `gas.maximum`, and the tokens whose change is not `'0'`.
- Uses `BigInt(...)`, which throws on non-numeric strings. The caller swallows that.

Internal `tokenDelta(report, previous)`: per token (case-insensitive key) the start is the previous `after`, or this report's `before` if the token is new. Only non-zero deltas are included.

### 4.7 adapters/policy-engine.adapter.ts

`PolicyDecisionRecord {requestId, stage: 'pre_policy'|'post_policy', stepIndex: number|null, result: PolicyCheckResult}` is HOST ONLY. It contains the raw reason, which can include private phone-book notes.

`PolicyEngineAdapterOptions`:

| Option | Meaning |
|---|---|
| `user?` | fixed policy (CLI/tests) |
| `getUserPolicy?` | `(userId, walletId) => UserConfigurables \| null` (DB-backed) |
| `getAcrossWalletLimits?` | `(userId) => AcrossWalletLimits \| null`. Required when `getUserPolicy` is set |
| `acrossWallets?` | fixed user-wide limits |
| `phoneBook?` | fixed phone book |
| `getPhoneBook?` | `(userId, walletId) => PhoneBook` |
| `history?` | `TransactionHistoryReader`. Required if rolling limits are configured |
| `nowNs?` | `() => bigint`. Undefined means `Date.now()*1e6` inside the engine |
| `onDecision?` | receives every raw result, including `missingPolicy` |

**`createPolicyEngineAdapter(options): PolicyEngine`**
- Throws `Error('A policy source is required')` if neither `user` nor `getUserPolicy` is given, and `Error('A user-wide policy source is required')` if `getUserPolicy` is given without `getAcrossWalletLimits`.
- `userFor(intent, ctx)` returns the fixed `user` if there is one. Otherwise it memoizes `getUserPolicy(userId, walletId)` in a `WeakMap<ExecutionIntent, Map<JSON[userId, walletId.lower], policy>>`, so there is one snapshot per resolved-intent object.
  A reduced intent in `prepare()` is a new object and triggers a new lookup.
- No policy gives `missingPolicy`, which sends `{success:false, reason:'POLICY_NOT_CONFIGURED: …', policyId:0}` through `decide`. The result is `policy_not_configured`.
- `decide(stage, stepIndex, requestId, result)` calls `onDecision`. Success gives `{allowed:true}`. Otherwise it returns `{allowed:false, reasonCode: policyReasonCode(reason), message: policyReasonMessage(code), policyId: result.policyId ?? 0}`.
  It never returns `intentHash`, so the `pre_policy_hash` check cannot trigger with this adapter.
- `evaluatePreBatch(resolved, ctx)` builds a request over all steps and calls `evaluateBatchLimits(request, user, history, nowNs?.(), acrossWallets ?? getAcrossWalletLimits?.(userId) ?? null)`.
- `evaluatePreSimulation({stepIndex, resolvedIntent}, ctx)` builds a one-task request `[stepIndex]`. The phone book is `getPhoneBook?.()`, then `phoneBook`, then `{version:'1', blocked:[]}`. Calls `evaluatePrePolicy`.
- `evaluatePostSimulation({stepIndex, resolvedIntent, cumulativeIntent, report}, ctx)` builds a request over all cumulative steps and calls `evaluatePostPolicy(request, toPolicyReport(report), user)`.
  No usage or options are passed.

**`toPolicyRequest(intent, ctx, stepIndexes): PolicyRequest`** returns `{requestId, userId, walletId, tasks: stepIndexes.map(toPolicyTask)}`.

**`toPolicyTask(intent, stepIndex): PolicyTask`**: `taskId = 'step-N'`, `kind`, `chainId`, `account`.
- Native: `recipient = step.to`, `asset {kind:'native'}`, `amount = step.value`.
- Otherwise: `decodeErc20TransferData(step.data)` supplies `recipient` and `amount`, with `asset {kind:'erc20', token: step.to}`.
- Throws `'step index out of range'`. The decoder may also throw. Either throw rejects the adapter promise and becomes `internal_error` in the orchestrator.

`toPolicyReport(report)` (internal) normalizes `accountState.entryPointDeposit` to `null` when absent.

**`policyReasonCode(reason)`**: the regex `^(?:\[[^\]]*\]\s*)?([A-Z][A-Z0-9_]{0,62}):` returns the lowercased code. Anything else returns `'policy_denied'`.

**`policyReasonMessage(code)`** looks up the `POLICY_MESSAGES` table (27 codes, see [policy.md §5](policy.md#decision-codes)). Unknown codes get `'A policy check prevented this request.'`.

Every engine failure, including `USER_APPROVAL` severity findings, becomes a deny ("fails closed").

### 4.8 scripts/orchestrate.ts

`npm run orchestrate -- [--prepare] [--yes] [--trace] [--user <id>] [--host-record <file>] [--policy <file>] [--phone-book <file>] <intent.json>`
(`--save` is accepted and ignored. `--policy`/`--phone-book` default to `config/user-configurables.json` and `config/phone-book.json`.)

| Function | Behaviour |
|---|---|
| `askApproval(request)` | prints the resolved steps (ERC-20 decoded), simulated ETH change, max gas, notices and intent hash to stderr. `--yes` approves. A non-TTY without `--yes` returns `{approved:false, reasonCode:'no_interactive_approver'}`. Otherwise prompts `y/N`. Returns `approvalId 'dev-<ms>'` or `user_rejected` |
| `createLocalWallet(rpcUrl, logger).execute(intent)` | needs `DEV_WALLET_PRIVATE_KEY` (`0x`+64 hex), else `dev_wallet_key_missing`. Needs a loopback RPC host and chainId 31337, else `dev_wallet_local_chain_only`. The key's address must equal the account, else `dev_wallet_account_mismatch`. Sends each step with viem and waits for the receipt. Revert gives `step_reverted`, send error gives `send_failed`. Logs `transaction mined` (`txHash`, block) |
| `main()` | `loadConfig()` (`--trace` forces debug+pretty) and a stderr logger. Exits 2 if the intent path is missing or the simulator is not enabled/configured, or if `loadPolicyConfiguration` fails. Creates a `ForkSessionPool` with `maxSessions:1`. Builds the orchestrator with: a pass-through resolver (`parseExecutionIntent`), access that allows everything, `createPolicyEngineAdapter({...policy, onDecision})` (prints `HOST ONLY …` raw reasons to stderr), the terminal approval and the local wallet. Context: `userId = --user ?? lowercased intent account ?? 'dev-user'`, `walletId = userId`, `sessionId = dev-<pid>`, `source 'USER'`. Prints the handoff (HOST ONLY). **Always** calls `recordPreparedRun({run, raw, context, ttlMs})`, also for `run()`. Optionally writes `--host-record` (mode 0600, error reduced). Writes the result JSON to stdout. Exit 0 iff the status is `awaiting_signature` (prepare) or `execution_succeeded` (run), else 1. Closes the pool in `finally` |
| top-level `.then` | `ConfigError` prints its message and exits 1. Other errors print only name and code, then exit 1 |

Env read: `DEV_WALLET_PRIVATE_KEY`, `DEV_WALLET_RPC_URL` (default `SIMULATOR_FORK_URL`), plus everything `loadConfig` reads (`SIMULATOR_*`, `LOG_*`, `APP_DB_PATH`, execution TTL).

### 4.9 Test fixtures — core/test/fixtures/orchestrator

| File | Content |
|---|---|
| `two-transfers.json` | 2 native transfers (0.1 and 0.2 ETH) from Anvil #0, chain 31337 |
| `blocked-recipient.json` | 2 transfers. Step 2 goes to `0x90F7…b906`, which `phone-book.local.json` blocks |
| `over-limit.json` | 1 transfer of 3 ETH (above the local 2 ETH per-tx limit) |
| `three-transfers-middle-fails.json` | 0.1, 0.5 and 0.05 ETH from `0x7E5F…5Bdf`. Used to demonstrate step dropping |
| `phone-book.local.json` | blocks `0x90F79bf6EB2c4f870365E785982E1f101E93b906` |
| `user-configurables.local.json` | chain 31337, both ops, 2 ETH per tx, gas ≤ 1e15 wei, no daily limit, autopay off |

## 5. Protocols & data formats

**Result examples** (from tests):

```json
{ "status": "awaiting_signature", "requestId": "req-1", "stage": "handoff", "ticketId": "run-1", "stepCount": 2,
  "droppedSteps": [{ "stepIndex": 2, "reasonCode": "not_enough_eth" }],
  "simulation": { "allSucceeded": true, "failedStep": null, "balanceChangesExplained": true,
                  "notices": ["recipient_is_contract"],
                  "steps": [{ "stepIndex": 1, "kind": "native_transfer", "status": "success", "reasonCode": null },
                            { "stepIndex": 3, "kind": "native_transfer", "status": "success", "reasonCode": null }] } }
{ "status": "pre_policy_denied", "requestId": "req-1", "stage": "pre_policy", "stepIndex": null,
  "reasonCode": "prompt_amount_limit_exceeded", "policyId": 1,
  "message": "Total amount in this prompt exceeds your configured limit." }
{ "status": "post_policy_denied", "requestId": "req-1", "stage": "post_policy", "stepIndex": 1,
  "reasonCode": "gas_limit_exceeded", "policyId": 14, "message": "The simulated maximum gas cost exceeds your configured limit.",
  "failures": [{ "stepIndex": 1, "reasonCode": "gas_limit_exceeded", "policyId": 14, "message": "…" }] }
{ "status": "simulation_failed", "requestId": "req-1", "stage": "simulate", "stepIndex": 2, "failedStep": null,
  "errorCode": "SIMULATION_TIMEOUT", "retryable": true }
{ "status": "integrity_failed", "requestId": "req-1", "stage": "approval", "stepIndex": null, "check": "approval_hash" }
{ "status": "execution_failed", "requestId": "req-1", "stage": "execute", "stepIndex": 3, "executedSteps": 2, "reasonCode": "step_reverted" }
```

**Handoff `transactionRequests[i]`**: `{stepIndex, chainId, from, to, value, data, gas?, nonce?, maxFeePerGas?, maxPriorityFeePerGas?}`
(the domain `TransactionRequestSchema`). `stepIndex` is the reduced numbering. `plan.keptSteps` maps it back to the proposal.

**Trace line example** (JSON via pino): `{"level":30,"module":"orchestrator","runId":"…","requestId":"req-1","stage":"post_policy","stepIndex":2,"decision":"deny","reasonCode":"gas_limit_exceeded","durationMs":0,"msg":"stage finished"}`.
The allowed keys (tested) are `level, time, pid, hostname, module, msg, runId, requestId, stepIndex, stage, decision, reasonCode, errorCode, durationMs, status, forkPid, forkPort, result`.

**DB**: the orchestrator touches none. Callers store `{...hostOnly, result}` as `final_json` and the raw intent as `raw_json` in table
`simulation_results` (renamed from `orchestrator_runs` by migration 24) through `saveOrchestratorRun`. `intent_hash` is `hostOnly.fullIntentHash`.
Execution tickets read `final_json.handoff` and `final_json.simulation`. See the repositories and execution specs.

**`contracts/policy-decision.schema.json`**: `{success: boolean, reason: string (1..4000)}`, both required, `additionalProperties:false`.

**Env**: `ORCHESTRATOR_LOG_RAW` (via `getConfig().orchestrator.logRaw`, default false, rejected with `ConfigError` when `NODE_ENV=production`).
CLI env is listed in §4.8.

## 6. Interactions with other modules

1. **MCP `propose_transaction`** ([propose_transaction.ts](../../core/src/mcp/mcp_tools/propose_transaction.ts)):
   1. Validates the args.
   2. `getContext()` returns the host identity.
   3. `buildProposedIntent` (host account wins, host-made `requestId`, decimal `value` → `parseEther`).
   4. `orchestrator.prepare(intent, ctx)`.
   5. `record` → `recordPreparedRun` (one DB transaction: `saveOrchestratorRun` plus the execution ticket if `awaiting_signature`).
   6. On abort after save, the ticket is rejected with `run_cancelled`.
   7. Returns `run.result` to the model.
2. **MCP `simulate_transaction`**: the same intent goes through `prepare()`. The run is saved with `saveSimulationResult` (no ticket). `awaiting_signature` is
   re-labelled `simulation_passed` with `simulationId`.
3. **Composition** ([host_runtime.ts](../../core/src/mcp/host_runtime.ts) `lazyOrchestrator`):
   - Built on the first call. Needs `SIMULATOR_ENABLED`/`FORK_URL`/`CHAIN_ID`.
   - Policy from files (`MCP_POLICY_FILE`, `MCP_PHONE_BOOK_FILE`) via `loadPolicyConfiguration`, giving `createPolicyEngineAdapter({user, phoneBook, onDecision})` (logs only stage/stepIndex on deny).
   - Resolver: `parseExecutionIntent(normalizeSteps(intent))` (decimal → wei again).
   - Access allows everything. Approval and wallet throw ("only prepare()").
   - `simulator = ForkSessionPool`.
4. **Simulator**: `openSession(resolved)` once per `#checkSteps` pass, `runStep(N)` for each N in order, `close()` in `finally`. A `SimulatorError` becomes `simulation_failed`.
   `hashExecutionIntent` binds reports to cumulative intents.
5. **Policy engine** (via the adapter): pre-batch once, pre-policy per step (one-task batch), post-policy once on the final successful candidate (full tasks plus final cumulative report). See [policy.md](policy.md).
6. **Execution tickets**: the orchestrator only produces `hostOnly.handoff` and `ticketId = runId`. Ticket creation is in `execution/record-prepared-run.ts`.
7. **CLI**: `scripts/orchestrate.ts` follows the same flow as (3), plus `run()` with the terminal approval and the dev wallet.

## 7. Error model

- The orchestrator **never throws** from `run`/`prepare`. Every failure becomes a result variant (an escaped throw becomes `internal_error` with stage `resolve`).
- `internal_error`: a dependency threw (resolver, access, pre-batch, pre, post, approval), the resolver output failed `parseExecutionIntent`, a non-`SimulatorError` came from the simulator,
  the session step count did not match, or the handoff construction failed. The raw error is kept in `hostOnly.error`.
- `simulation_failed`: either a `SimulatorError` (`errorCode`, `retryable`) or `outcome.allSucceeded !== true` (`failedStep`).
- `integrity_failed`: one of five hash/id checks. The span reasonCode is `integrity_<check>`.
- Denials (`access_denied`, `pre_policy_denied`, `post_policy_denied`, `approval_rejected`) carry sanitized codes. A non-conforming code becomes `invalid_reason_code`.
- Wallet: a throw gives `wallet_error`. A short success gives `incomplete_execution`. Partial execution reports `executedSteps`.
- The adapter throws at construction on a missing policy source. At runtime, engine exceptions (e.g. ERC-20 decode, invalid amount in pre-policy) become rejected promises, which the orchestrator turns into `internal_error`.

## 8. Tests

| File | Verifies |
|---|---|
| `orchestrator.test.ts` (45) | Ordered cumulative simulation, concurrent access/pre checks, one batch post-policy decision after all steps succeed, and approval waiting for that decision. Resolver/report/approval integrity, fail-closed deny and exception paths, fork cleanup, partial wallet outcomes, safe logging, trace completeness and host-only summaries. |
| `prepare.test.ts` (6) | `awaiting_signature` shape and that it stops before approval/wallet. Handoff hash, requests and freezing. Pre-handoff stops equal `run()`. No leaks. Digest sanitizes notices and kinds. Trace ends with `handoff` |
| `prepare-drop.test.ts` (9) | A failed step is dropped and re-checked on a fresh fork, with the plan and reduced hash. Multiple drops. All failing keeps the original numbering. A policy deny is never dropped. A second-pass deny maps to the original step. A simulator error is not dropped. Pinned nonces are not reduced. `run()` never drops. The `step dropped` trace line is emitted with no leaks |
| `policy-engine.adapter.test.ts` (15) | Pre-batch passes the trusted userId/walletId to the policy and history readers. Prompt limit stops before the loop. A passing prompt check continues. Rolling 24 h/30 d limits use the dummy table. Steps map to tasks (ERC-20 decoded). Single-step pre-policy. Blocked recipient (native/ERC-20) with the note kept host-only. USER_APPROVAL becomes a deny. Unsupported chain. Post gas limit. Post denial message/policyId in result and failures. `policyReasonCode`. The orchestrator stops at the blocked step |
| `simulation-summary.test.ts` (4) | Per-step native deltas, per-step token deltas that add up to the total, failed last step, empty input gives null |
| `generate-policy-flow-cases.ts` | Script (not a `*.test.ts`). Runs 6 cases with the real adapter and engine, the fake simulator/access/approval/wallet, the dummy history (rows of 5 wei at −1 h and −10 d) and an encrypted temp DB. Asserts status, simulation count, decisions and DB round-trip, then writes the JSON |

**`ORCHESTRATOR_FLOW_CASES.json` structure**: `{note, nowEpochNanoseconds, cases[6]}`. Each case is
`{case, input:{rawIntent, userConfigurables, phoneBook, transactionHistoryRows, simulatorFixture}, preBatchPolicy (raw PolicyCheckResult|null),
loop:[{stepIndex, access, prePolicy, simulator (report), postPolicy}], orchestratorResult, database:{table:'orchestrator_runs', status, raw_json, final_json}, assertions{…: true}}`.

| Case | Result |
|---|---|
| 01 | `prompt_amount_limit_exceeded`, stepIndex null |
| 02 | `recipient_blocked` at step 2 |
| 03 | `post_policy_denied` with one gas denial on the final batch report (step 3) |
| 04 | `execution_succeeded` |
| 05 | `daily_spending_limit_exceeded`, stepIndex null |
| 06 | `monthly_spending_limit_exceeded`, stepIndex null |

## 9. Notes & observations

- **Stale table name.** The flow-case generator runs `SELECT … FROM orchestrator_runs`, and the committed JSON says `table:'orchestrator_runs'`. But
  `saveOrchestratorRun` writes `simulation_results`, and migration 24 renamed `orchestrator_runs` to `simulation_results`.
  `orchestrate.ts` also prints "run stored in orchestrator_runs" and "ticket stored in execution_tickets", but migration 24 drops `execution_tickets`.
  docs/orchestrator.md likewise still describes `orchestrator_runs` and says "migration 5".
- `contracts/policy-decision.schema.json` has `additionalProperties:false` and no `policyId`, while `PolicyCheckResult` always has `policyId`. No code references the schema.
- **Production wiring (updated).** `host_runtime.ts:449-463` now passes `getUserPolicy`, `getAcrossWalletLimits`, `getPhoneBook` (DB blocked contacts) and `history` (`transactionSpendingRepository`). The earlier note that DB policy is not consulted is obsolete; see [policy.md](policy.md).
- The adapter never returns `intentHash`, so the `pre_policy_hash` integrity check cannot fire in production.
- The resolver is a pass-through stand-in in both compositions. The access layer always allows. `run()` is reachable only from the CLI.
- An escaped exception in `#start` is always reported as `stage:'resolve'`.
- `OrchestratorDependencies.logRawOutput` is documented as emitting a "`run output (raw)`" line. The actual message is `run output (raw, private)`.
- The integrity check compares against the raw `intent.requestId`, while results carry the sanitized id. A non-conforming id still passes integrity if the resolver echoes it, and the result shows `invalid_request_id`.
- `simulate_transaction` uses `prepare()`, so dry runs also drop failing steps.

**docs/orchestrator.md vs the code**

| Doc claim | Code |
|---|---|
| hostContext is `{userId, sessionId, source}` | `walletId` also exists |
| Adapter options are `{user, phoneBook, history?, nowNs?, onDecision}` | Also `getUserPolicy`, `getAcrossWalletLimits`, `acrossWallets`, `getPhoneBook` |
| Pre-policy includes "autopay" | Autopay checks are commented out |
| "68 tests: Orchestrator (43), Policy adapter (9)" | Now 45 + 6 + 9 orchestrator tests and 15 adapter tests |
| `USER_APPROVAL` findings listed as `TRANSACTION_LIMIT_EXCEEDED`, `AUTOPAY_LIMIT_EXCEEDED`, `GAS_LIMIT_EXCEEDED` | Prompt, daily, monthly and across-wallet exceedances are also `USER_APPROVAL` |

## 10. What is implemented now (since the 2026-11-30 revision)

- **Eligible-subset preparation (`prepare()` is `selective`).** `#checkEligible` (`orchestrator.ts`) retains one private `SimulationSessionPort` across candidate revisions: if a step fails in simulation (`errorCode === null`) or is item-denied by pre-policy with `transaction_limit_exceeded` or `unsupported_operation`, it records the drop in `removed` (with report/policy), drops its `dependsOn` descendants as `dependency_failed`, computes the longest unchanged successful prefix (`reusablePrefixLength`), restores the corresponding Anvil checkpoint via `session.rewindTo(prefixLength, candidate)` (recreating the consumed snapshot and truncating discarded evidence), and executes only the remaining suffix. A blocked recipient stops the entire request. Dropping is refused when any step has a fixed `nonce` or is `contract_deploy`/`contract_setup`. Final `plan` = `{originalStepCount, keptSteps, droppedSteps}`; `originalOutcomes` map every original position to its simulated status, reason and `executableStep`. `run()` (CLI only) does not drop.
- **Aggregate rules run once on the survivors.** `evaluatePreBatch` (prompt/daily/monthly/across-wallet) runs on the final surviving candidate and never causes further drops (`:225-245`); the cumulative gas rule runs on the final candidate's last report.
- **Unbounded batches.** No step cap in orchestrator, schema, ticket tables (migration 41) or HTTP routes. Cost grows with batch size because each attempt re-simulates and each report is cumulative; stored `final_json` is limited to 1,000,000 characters per column.
- **Reviewed execution pipeline** (`core/src/transactions/`): `begin` records an immutable `AttemptSnapshot` (queued items with source inputs, origins, workflow context) into `transaction_attempts` (status `simulating`, up to three corrections: `CORRECTIONS_EXHAUSTED`); `simulated` binds the stored simulation to the snapshot by re-hashing the intent (`SIMULATION_MISMATCH` otherwise) and moves to `reviewing`; `reviewed` stores the fresh reviewer's decision (`approved`/`dry_run`/`rebuild_required`/`cannot_proceed`/`stop`); `execute` is the only publisher (see [execution.md](execution.md) §10). The model never receives an attempt ID or simulation ID.
- **Reference origins** (`reference_origins` table; `recordOrigins`/`origins` traverse nested placeholders through `referencesIn`) give the reviewer provenance for exact conversions. See [phonebook-and-references.md](phonebook-and-references.md).
- **Workflow limits at publication.** `enforceWorkflowLimits` (root run must be `running`/`awaiting_execution`, same wallet/chain/execution mode/Autopay session; sums candidate + earlier confirmed native/token spending and reviewed gas; refuses while earlier steps are pending). Codes: `WORKFLOW_NOT_CURRENT`, `WORKFLOW_PENDING_EXECUTION`, `WORKFLOW_USAGE_UNAVAILABLE`, `WORKFLOW_PROMPT_LIMIT_EXCEEDED`, `WORKFLOW_GAS_LIMIT_EXCEEDED`.
- **Autopay propagation.** `HostContext.executionMode`/`autopaySessionRef` are copied into `hostOnly.autopay.sessionId` (`:131-135`) and later determine `ticket.executionMode`.
- **Chat trace.** `context.turnId` links run spans to the owner-visible chat trace (`chatTrace`, best effort).

## 11. Trust boundary

- `HostContext` is built by the host from the authenticated session (`walletId`, `userId`, `sessionId`, `executionMode`); the model supplies only the intent, never the account (host replaces it with the selected connected or Autopay wallet, `host_runtime.ts:246-256`).
- Order is fixed in code: resolve → batch policy → per-step access ∥ pre-policy → simulation → integrity (report bound to the intent hash, session ID and step index) → post-policy. A policy, integrity or infrastructure failure stops the run; none of it is model-decidable.
- The LLM-facing result carries only enum statuses, sanitized codes (`safeReasonCode`, `safeRequestId`) and counts; addresses, amounts, raw reasons and errors stay in `hostOnly`.
- `ORCHESTRATOR_LOG_RAW=true` writes the host-only record (resolved addresses/amounts, reports) as one log line; refused when `NODE_ENV=production` (`config/env.ts:170`). Pino redaction does not cover these fields.

## 12. Config / env

`ORCHESTRATOR_LOG_RAW` (false). Simulator and execution knobs are in [simulator.md](simulator.md) and [execution.md](execution.md); `EXECUTION_TICKET_TTL_MS` (900000) governs the review age limit enforced by `reviewed-execution.ts`. The reviewed workflow correction cap (3) and budgets are hard-coded.

## 13. Known issues / limitations / pending work

1. **Resolver and access layer are stand-ins.** `host_runtime.ts:447-448`: `materializeExecutionIntent` is `parseExecutionIntent(normalizeSteps(intent))` and `accessLayer.checkStep` always returns `allowed:true`. Reference resolution happens earlier (reference gate) and there is no separate on-chain access/contract allow-list layer here.
2. **Incremental snapshot rollback implemented.** `#checkEligible` retains one `SimulationSessionPort` across candidate revisions and uses `EoaSimulationSession.rewindTo(prefixLength, nextIntent)` (`evm_snapshot` / `evm_revert` with root + per-step checkpoints and consumed-snapshot recreation) to execute only the remaining suffix after exclusions. Falls back to opening a new session only when `rewindTo` is absent on a port.
3. **Selective drop is disabled for fixed-nonce intents** (`orchestrator.ts:271`): a failing step then aborts the whole preparation.
4. **Severity lost.** Every policy failure, including limit exceedances, is `pre_policy_denied`; users cannot approve past a limit.
5. **Escaped exceptions are reported as `stage:'resolve'`** (`#start` catch). The adapter never returns `intentHash`, so the `pre_policy_hash` integrity check cannot fire.
6. **Raw-log mode** leaks resolved values to logs outside production (`orchestrator.trace.ts` `runRawOutput`); the `onNotEvaluated` default writes to `console.error`.
7. **Attempt/publish idempotency.** `execute()` returns the existing ticket when the attempt is already `published`, but there is no request-level deduplication across chat retries (handover section 10).
8. **Quadratic reports and a 1 MB column bound** limit large batches (handover section 6).
9. **`docs/orchestrator.md` is superseded** by this file; its statements about `orchestrator_runs`, migration 5 and `execution_tickets` are historical.
