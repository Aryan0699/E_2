# Fresh intent reviewer and reviewed execution

## 1. Purpose & scope

After the builder has queued transactions and called `simulate_transaction({})`, the host runs core's policy checks and fork simulation, stores the result, then asks a **separate, fresh LLM call** (the intent reviewer) whether what was built matches what the user asked for. The reviewer never sees the builder's conversation and cannot ask questions. If it approves a *send*, **host code** publishes an execution ticket from the already-stored simulation; the builder has no tool that creates tickets and the simulation is not run again at publication.

This document covers: the reviewer agent, its exact comparison tool, the host-side workflow (`createReviewedExecution`), the attempt/origin provenance tables, bounded corrections, expiry, and the parent-request budget check. The builder, planner and shared startup are documented in [agents.md](agents.md) and [planner-runtime.md](planner-runtime.md); the simulation/policy pipeline in [orchestrator.md](orchestrator.md), [simulator.md](simulator.md) and [policy.md](policy.md); wallet signing in [execution.md](execution.md).

| File | Lines | Role |
|---|---|---|
| [agents/openai-sdk/src/minimal/reviewer.ts](../../agents/openai-sdk/src/minimal/reviewer.ts) | 205 | `ReviewSchema`, reviewer `INSTRUCTIONS`, `exactComparison`, `reviewPacket`, `createIntentReviewer` |
| [agents/openai-sdk/src/minimal/tools.ts](../../agents/openai-sdk/src/minimal/tools.ts) | 373 | `turnTools`: private build queue, `simulate_transaction` interception, review loop, correction counter, publication call, origin recording |
| [core/src/transactions/intent-review.ts](../../core/src/transactions/intent-review.ts) | 83 | Types: `QueuedItem`, `ReferenceOrigin`, `AttemptSnapshot`, `IntentReview`, `TransactionWorkflow` port, `WorkflowContext`, `referencesIn`, `ReviewWorkflowError` |
| [core/src/transactions/reviewed-execution.ts](../../core/src/transactions/reviewed-execution.ts) | 135 | `createReviewedExecution`: `begin`, `simulated`, `reviewed`, `execute`, `abandon`, `recordOrigins`, `origins` |
| [core/src/transactions/workflow-limits.ts](../../core/src/transactions/workflow-limits.ts) | 58 | `enforceWorkflowLimits`: parent-request prompt/gas budget at publication (planned runtime only) |
| [core/src/repositories/reference-origins.repository.ts](../../core/src/repositories/reference-origins.repository.ts) | 28 | `reference_origins` get/record |
| migrations 38, 39, 40 in [core/src/db/migrations/index.ts](../../core/src/db/migrations/index.ts) | — | `transaction_attempts`, `reference_origins`, `root_run_id` |
| [scripts/minimal-review.test.ts](../../agents/openai-sdk/scripts/minimal-review.test.ts) | 462 | Offline reviewer/queue/publication tests |

## 2. End-to-end flow

```mermaid
sequenceDiagram
  participant B as Builder LLM
  participant T as turnTools (host adapter)
  participant M as MCP simulate_transaction
  participant W as createReviewedExecution (DB)
  participant R as Intent reviewer LLM
  B->>T: build_txn / build_smart_txn / swap_tokens (many)
  T->>T: queue private unsigned steps + QueuedItem (input as model wrote it)
  B->>T: simulate_transaction({})
  T->>T: resolve account/chain via trusted gate, freeze queue
  T->>W: begin(snapshot) -> attempt id (status simulating)
  T->>M: steps, chainId, account (host-supplied)
  M-->>T: simulationId + model-safe digest
  T->>W: simulated(attempt, simulationId) -> checks hash(steps) == stored intent
  T->>R: packet (sanitized request, items, outcomes, gas, origins)
  R-->>T: decision, mode, findings, warnings
  T->>W: reviewed(attempt, decision)
  alt rebuild_required
    T->>T: clear queue, unfreeze (max 3 corrections)
    T-->>B: findings; builder rebuilds ALL items
  else cannot_proceed
    T-->>B: reason; stop
  else approve + dry_run
    T-->>B: reviewed preview (simulation_ready event)
  else approve + send + executable items
    T->>W: execute(attempt) -> ticket from stored simulation
    T-->>B: host observation execute_txn (ticket id)
  end
```

## 3. The reviewer agent ([reviewer.ts](../../agents/openai-sdk/src/minimal/reviewer.ts))

### 3.1 Output contract

`ReviewSchema` (strict zod, [reviewer.ts:8-13](../../agents/openai-sdk/src/minimal/reviewer.ts)):

```
decision: approve | rebuild_required | cannot_proceed | needs_builder | stop
mode:     send | dry_run | unclear
findings: string[1..1200 chars] max 12
warnings: string[1..1200 chars] max 12 (optional)
```

`needs_builder` and `stop` are legacy values: the host rewrites them to `cannot_proceed` ([tools.ts:235](../../agents/openai-sdk/src/minimal/tools.ts)). `mode: unclear` is rewritten to `dry_run` ([tools.ts:237](../../agents/openai-sdk/src/minimal/tools.ts)). In planned `prepareOnly` workflows every approved result is forced to `dry_run` ([tools.ts:236](../../agents/openai-sdk/src/minimal/tools.ts)). The prompt asks for only `approve | rebuild_required | cannot_proceed` and `send | dry_run`.

The host additionally attaches `comparisons[]` and `comparisonErrors[]` (expression + boolean / reason code) recorded from the reviewer's calculator calls ([reviewer.ts:141-203](../../agents/openai-sdk/src/minimal/reviewer.ts)).

### 3.2 Decision semantics (what the prompt tells the model)

| Decision | When | Host effect |
|---|---|---|
| `approve` | Construction matches the request, including legitimate individual exclusions (a correctly built item that failed simulation/policy) unless the user's conditions prohibit them | `dry_run`: reviewed preview; `send` with executable items: publication; `send` with 0 executable items: queue cleared, preparation stopped |
| `rebuild_required` | Only a **concrete construction mismatch** (wrong recipient/amount reference/asset/function/parameters/count/order; contact name not resolved; missing provenance) | Queue emptied; builder must rebuild all items; at most 3 corrections |
| `cannot_proceed` | Essential intent evidence missing or unverifiable, explicit non-gas conditions (all-or-none, prerequisite) cannot be satisfied | Queue cleared, preparation stopped, reason returned; no clarification, no unchanged rebuild |

Other prompt rules: user-stated **gas** conditions are advisory (approve matching construction, put the excess in `warnings`); backend policy denials stay mandatory and cannot be overridden; the reviewer does not enforce policies or judge contract safety; builder conversions and encoding are "trusted"; `swap_tokens` approvals/USDT reset are prerequisites, not extra transfers; `to_base_units` output references are legitimate in smart-call atomic-unit parameters and illegitimate as decimal ETH/swap input; `mode` is `send` only when the original request plus clarification answers authorizes wallet execution (tests/hypotheticals/simulations are `dry_run`; ambiguity means `dry_run`); with a workflow packet the original request wins over the plan, and the reviewer must check that completed + active + pending scopes together cover every original objective and never approve a promise of atomic all-or-none execution across staged sends.

### 3.3 The reviewer's only tool: exact comparison

The reviewer is given an in-process pseudo MCP server `intent-review-comparisons` with one tool named `reference_calculator` (distinct from the builder's floating-point MCP tool of the same name). It takes `{expression}` and returns `{satisfied: boolean}` or `{error:{code:'COMPARISON_UNAVAILABLE', reasonCode, ...}}`.

Processing ([reviewer.ts:163-191](../../agents/openai-sdk/src/minimal/reviewer.ts)):

1. `expand`: replace each `<Placeholder_NumberN>` by its recorded derivation from the packet's `referenceOrigins`: `reference_calculator` origins expand to their saved expression; `to_base_units` origins expand to `(amount) * 10^decimals` using the verified decimals. Depth limit 32, cycle detection, 4096-character result cap.
2. `references.resolveArgs({expression}, {userId, chatSessionId})` through core's reference gate, so hidden numeric values are substituted host-side. The model never sees them.
3. `exactComparison` (bounded rational arithmetic with BigInt: no `eval`, no floats): tokens `<= >= == != ** ^ < > + - * / ( )`, decimal numbers with optional grouping and exponent (|exp| <= 1000), power exponent integer 0..36, <= 256 tokens, <= 4096 characters, complexity bounded to 10 000 digits, exactly one comparison operator.
4. Only the model's expression and a reason code are stored on failure, never resolved values.

### 3.4 Budgets

`maxTurns: 6` hard-coded ([reviewer.ts:199](../../agents/openai-sdk/src/minimal/reviewer.ts)); token usage is added to the builder invocation's budget through `accountTokens` (`reviewTokens`, [agent.ts:214-216](../../agents/openai-sdk/src/minimal/agent.ts)). A reviewer that returns malformed JSON throws in `ReviewSchema.parse`; the exception is caught by `turnTools` which freezes and clears the queue and abandons the attempt (fail closed, [tools.ts:353-369](../../agents/openai-sdk/src/minimal/tools.ts)). There is no separate wall-clock timeout beyond the invocation's abort signal.

## 4. Host side: `turnTools` review loop ([tools.ts:160-285](../../agents/openai-sdk/src/minimal/tools.ts))

- **Queue**: build tools are intercepted. `lockContext` fixes chain and account once (chain must be in `allowedChains`/the host chain; any model-supplied `account` must equal the SIWE wallet). `chainId` in tool args is always overwritten with the locked chain ([tools.ts:167](../../agents/openai-sdk/src/minimal/tools.ts)). The unsigned step returned by the MCP builder is validated by `ExecutionStepSchema`, then pushed to the private `queue`; a `QueuedItem` records `tool`, `input` (args **as the model wrote them**, i.e. placeholders, before reference resolution), the step and, for swaps, the private quote. The model receives only `{status:'queued', queuedCount}` (+ swap `addedCount`, `slippageBps`).
- **Serialisation**: build and prepare calls run through a promise chain (`mutations`); build results are cached per tool-call id so duplicate SDK deliveries do not double-queue.
- **Base-unit guard**: a `to_base_units` reference passed as `build_txn.value` or `swap_tokens.amountIn` is rejected (`INVALID_INPUT`) ([tools.ts:303-306](../../agents/openai-sdk/src/minimal/tools.ts)).
- **Freeze and resolve**: `simulate_transaction` accepts only `{}` in workflow mode, resolves `{steps, chainId, account}` through the trusted gate (which also validates Autopay session/owner/network), sets `host.walletAddress` to the effective execution wallet, freezes the queue and `begin`s an attempt.
- **After simulation**: statuses `internal_error`, `integrity_failed` or a simulation error with `errorCode !== null` abandon the attempt and stop preparation. Otherwise the packet is built and reviewed.
- **Corrections**: on `rebuild_required` the queue is cleared and unfrozen; the invocation counter `rebuilds` allows three, the fourth is turned into `cannot_proceed` ("Three construction corrections were exhausted", [tools.ts:240-246](../../agents/openai-sdk/src/minimal/tools.ts)). The DB enforces the same bound independently: `begin()` fails `CORRECTIONS_EXHAUSTED` when `correction_count + (previous.status === 'rebuild_required') > 3` ([reviewed-execution.ts:50-55](../../core/src/transactions/reviewed-execution.ts)); the count persists across clarification because `taskId` is stable (minimal: run id; planned: `<root>:<stage>`).
- **Publication**: `approve` + `send` + `executableCount > 0` calls `workflow.execute(attemptId)`; on success an `execute_txn` observation (host-created, not an LLM choice) and `ticket_ready` event follow. `REVIEW_EXPIRED` abandons the attempt so the builder can simulate the retained frozen queue again.
- **Dry run**: `approve` + `dry_run` emits `simulation_ready` (the UI fetches `GET /chat/simulations/:id`); no ticket, no wallet prompt.
- **Allowed tools**: with a workflow configured, `propose_transaction` and `execute_txn` are removed from the builder's allowlist ([tools.ts:96-99](../../agents/openai-sdk/src/minimal/tools.ts)).

## 5. Reviewed execution workflow ([reviewed-execution.ts](../../core/src/transactions/reviewed-execution.ts))

`createReviewedExecution(host, taskId, {ttlMs?, now?, rootRunId?})` binds one invocation to `host.userId`, `host.chatSessionId`, the lower-cased wallet and chain. The DB row is authoritative.

### 5.1 `transaction_attempts` (migration 38, `root_run_id` added by 40)

| Column | Meaning |
|---|---|
| `id` | Construction attempt id (distinct from the wallet claim `attemptId` in [execution.md](execution.md)) |
| `task_id`, `attempt_number`, `correction_count` | Logical task and its attempts; unique `(task_id, attempt_number)` |
| `user_id`, `session_id`, `wallet_address`, `chain_id` | Ownership; checked by `owned()` on every transition |
| `status` | `simulating`, `reviewing`, `dry_run`, `approved`, `rebuild_required`, `cannot_proceed`, `published`, `superseded`, `abandoned` |
| `snapshot_json` | `AttemptSnapshot`: sanitized request, workflow context, clarification answers, `items[]` (tool, model-written input, **resolved unsigned transaction**, swap quote) and `origins[]` |
| `simulation_id` (unique FK), `review_json` | Linked stored simulation and the stored `IntentReview` |
| `policy_fingerprint` | SHA-256 of the user's `user_policy_configs` rows and `phonebook_blocked` rows at `begin()` |
| `root_run_id` | Parent planned workflow run (null for minimal) |

Transitions: `begin` supersedes the previous attempt and inserts `simulating` (a `published` previous attempt fails `ALREADY_PUBLISHED`); `simulated(id, simulationId)` verifies ownership, status, that the stored simulation belongs to the same user/chat/wallet/chain/Autopay session, and that `hashExecutionIntent` of the stored intent equals the hash recomputed from the snapshot's transactions (`SIMULATION_MISMATCH` otherwise), then moves to `reviewing`; `reviewed` maps the decision to `dry_run`, `approved`, `rebuild_required` or `cannot_proceed`; `execute` publishes; `abandon` moves only `simulating|reviewing|approved` rows owned by the caller to `abandoned`. At backend startup `shared/chat-runtime.ts:51` abandons `simulating|reviewing|approved` attempts with `root_run_id IS NULL` (planned attempts are reconciled by the workflow instead).

### 5.2 `execute(attemptId)` checks (single DB transaction)

1. Row owned and current for this task/wallet/chain; stored simulation matches user/chat/wallet/chain/Autopay session.
2. Already `published`: return the existing ticket (idempotent).
3. Status must be `approved` and stored review `decision: approve`, `mode: send` (`REVIEW_REQUIRED`).
4. `record.createdAt + ticketTtlMs` (default `EXECUTION_TICKET_TTL_MS` 900 000 ms) must be in the future and `policy_fingerprint` unchanged (`REVIEW_EXPIRED`). The fingerprint covers policy and blocked-address rows only; it does not cover wallet balances, Autopay session state or chain state.
5. Stored `handoff` must exist and the result must be `awaiting_signature` (`NO_EXECUTABLE_TRANSACTIONS`).
6. Rebuild the candidate from the snapshot items using `handoff.plan.keptSteps`, then require equality of intent hash and of `intentToTransactionRequests(candidate)` with the stored handoff (`SIMULATION_MISMATCH`).
7. Planned only: `enforceWorkflowLimits` (see [planner-runtime.md](planner-runtime.md) section 5).
8. `createExecutionTicket` from the stored result (ticket id = simulation id), mark attempt `published`. No simulation, no MCP call.

### 5.3 Provenance: `reference_origins` (migration 38)

Primary key `(user_id, session_id, reference)`, `origin_json`, `INSERT ... ON CONFLICT DO NOTHING` (first writer wins, immutable). Only trusted producers are recorded ([tools.ts:327-341](../../agents/openai-sdk/src/minimal/tools.ts)): `resolve` (SUCCESS placeholder), `reference_calculator` and `to_base_units` (new reference), `read_chain` account balance (`raw`) and transaction `value`. The adapter records only references matching `^<Placeholder_(Number|Public_address)N>$` that were not already inputs, and `reference_calculator`/`to_base_units` additionally record their origin in core before returning. `origins(refs)` walks `inputRefs` transitively, scoped to the caller's user+chat. Origin rows hold tool name, the model-written input args (placeholders), input refs and, for conversion, the public asset descriptor (kind, chain, decimals and source, token address or the address placeholder, block number). Amount values stay in the encrypted vault.

## 6. Data the LLM provider receives (reviewer)

Request to the provider: system `INSTRUCTIONS` and **one user message = `JSON.stringify(packet)`** ([reviewer.ts:199](../../agents/openai-sdk/src/minimal/reviewer.ts)); the packet is built by `reviewPacket` ([reviewer.ts:100-137](../../agents/openai-sdk/src/minimal/reviewer.ts)):

| Packet field | Content | Real value or placeholder |
|---|---|---|
| `request` | Sanitized request text, including the `Untrusted attachment evidence (JSON):` block when present | Placeholders for detected entities; undetected text verbatim |
| `workflow` | `WorkflowContext` (planned only): organized request, constraints, active/completed/remaining subtasks, builder summaries, per-step verified statuses, origins, `prepareOnly` | Placeholders; builder prose may include real numbers copied from tool output |
| `clarificationAnswers` | `{question, answer}` pairs | Sanitized text |
| `referenceOrigins` | Origin chain records (section 5.3) | Placeholders; asset descriptors with registry/on-chain token addresses (public) |
| `chainId` | Execution chain id | Real number |
| `connectedWallet`, `accountRef` | Literal `<ConnectedWallet>` (`accountRef` is the effective execution account address passed through the wallet-masking function, so it also becomes `<ConnectedWallet>`) | Placeholder |
| `items[]` | `position`, `builder` tool name, `input` (args as the model wrote them), `observed` {transaction kind, `targetRefUsed` = `input.to`, function name, amount unit}, swap facts, `outcome` | See next rows |
| `items[].input` | build_txn: `to`, `value`; build_smart_txn: `to`, `value`, `function_name`, `input_types`, `output_types`, `parameters`, `parameter_tags`; swap_tokens: `tokenIn`, `tokenOut`, `amountIn`, `slippageBps` | Placeholders in normal use, but **raw literals if the builder typed them** (tool arguments are model-authored) |
| `items[].swap` (swaps) | `tokenIn`, `tokenOut` symbols, `quotedAmountOut`, `minimumAmountOut` (decimal output-token amounts), `slippageBps`, `stage` (approval/swap), `dependsOn` | **Real numbers** (live quote) |
| `items[].outcome` | `status` (`eligible`/`excluded`/`not_executable`), `reasonCode`, `gasCostWei`, `maxGasCostWei` | **Real gas figures** |
| totals | `totalGasCostWei`, `maximumGasCostWei`, `executableCount`, `preparationStatus` | Real numbers |

Not sent to the reviewer: calldata, resolved recipient/contract addresses, resolved amounts, transaction values, the builder's chat history, wallet or Autopay session identifiers, vault contents. The reviewer's calculator calls resolve numbers **host-side** and return only booleans.

## 7. Configuration

| Knob | Default | Notes |
|---|---|---|
| `OPENAI_MODEL` / `OPENAI_BASE_URL` / `OPENAI_API` | `gpt-5-mini` / unset / `responses` (or `chat_completions` when a base URL is set) | Same model for builder, planner, reviewer |
| Reviewer `maxTurns` | 6 (constant) | [reviewer.ts:199](../../agents/openai-sdk/src/minimal/reviewer.ts) |
| Corrections per task | 3 (constants) | [tools.ts:242](../../agents/openai-sdk/src/minimal/tools.ts), [reviewed-execution.ts:55](../../core/src/transactions/reviewed-execution.ts) |
| `MODEL_MAX_TOKENS_PER_TURN` | 100 000 | Shared with builder in one invocation (`reviewTokens` counted) |
| `EXECUTION_TICKET_TTL_MS` | 900 000 | Review/publication window |
| `HISTORY_LIMIT`, `CLARIFY_*` | see [planner-runtime.md](planner-runtime.md) | Not reviewer-specific |
| Review result size | 12 findings and 12 warnings, 1200 chars each | `ReviewSchema` |

## 8. Known issues / limitations / pending work

1. **Reviewer result dumped to the server console.** `console.log("Intent reviewer result:", result)` at [reviewer.ts:200](../../agents/openai-sdk/src/minimal/reviewer.ts) prints the SDK run result (input packet items, raw model output) to stdout of the backend process on every review, bypassing `flowLog`'s redaction policy ([flow-log.ts:1](../../agents/openai-sdk/src/flow-log.ts)). Contents are normally placeholders plus gas and quote numbers, but can include any raw literal the builder typed and attachment prose (handover P1).
2. **`mode: send` is decided only by the LLM from text that includes untrusted attachment evidence.** `request` contains the attachment block; the reviewer prompt says to treat the packet as data ([reviewer.ts:17](../../agents/openai-sdk/src/minimal/reviewer.ts)) but no code verifies authorization. In wallet mode a human still signs; in **Autopay mode the reviewer's `send` is the last gate before automatic signing**, bounded only by policy and the Autopay session limits.
3. **Builder-trusted conversions.** The reviewer never sees calldata or resolved values; "Builders' conversions and encoding are trusted" ([reviewer.ts:18](../../agents/openai-sdk/src/minimal/reviewer.ts)). It compares model-written *inputs* (placeholders) and the function name, not the encoded bytes. The host guarantees calldata matches the stored intent hash ([reviewed-execution.ts:66-72, 99-103](../../core/src/transactions/reviewed-execution.ts)) and tagged-call annotations decode against calldata (`decodeAnnotatedCall`), but a wrong ABI/function chosen by the builder can only be caught by the LLM reviewer's reading of names and by policy.
4. **Packet `input` is model-authored.** `buildInput` is copied from the args the model emitted ([tools.ts:307-310](../../agents/openai-sdk/src/minimal/tools.ts)); the placeholders there are resolved separately. If the model passes a literal address or number instead of a placeholder, that literal goes to the reviewer (and the provider) and into `snapshot_json`/`reference_origins`.
5. **Real quote and gas figures reach the provider.** `quotedAmountOut`, `minimumAmountOut`, `gasCostWei`, `maxGasCostWei`, totals ([reviewer.ts:123-135](../../agents/openai-sdk/src/minimal/reviewer.ts)) are real numbers and are also returned to the builder in the tool result ([tools.ts:267-271](../../agents/openai-sdk/src/minimal/tools.ts)). The reference gate never masks number rows ([reference-gate.ts:101](../../core/src/chat/reference-gate.ts)).
6. **Fail-closed but coarse parse handling.** A reviewer reply that is not exactly the strict schema (extra key, 13 findings) throws and aborts the preparation; the builder gets a transport-style error and the queue is discarded ([tools.ts:353-369](../../agents/openai-sdk/src/minimal/tools.ts)). There is no automatic reviewer retry.
7. **Correction counters live in two places** (invocation `rebuilds` and DB `correction_count`). They agree normally, but `rebuilds` resets for each builder invocation while the DB count persists per task; after a clarification the DB bound can be reached sooner than the invocation counter suggests.
8. **Policy fingerprint scope.** `fingerprint()` ([reviewed-execution.ts:28-31](../../core/src/transactions/reviewed-execution.ts)) covers policy and blocked addresses only. Balance changes, a revoked Autopay session or a changed chain state between review and wallet signing are caught only by later claim/preflight/receipt checks, not by `execute()`.
9. **Gas accounting.** `enforceWorkflowLimits` uses reviewed `maxGasCost` for earlier mined stages and exists only for planned runs ([workflow-limits.ts:23-47](../../core/src/transactions/workflow-limits.ts)); actual receipt fees are not persisted (handover P2).
10. **Large batches.** Stored simulation JSON is bounded at 1 000 000 characters per column; cumulative per-step reports can exceed it for very large batches and fail explicitly (handover P2). `swap_tokens` queue validation caps one swap build at 3 steps ([tools.ts:171](../../agents/openai-sdk/src/minimal/tools.ts)) but the queue itself has no count cap.
11. **Prepare-only vs send confusion.** In minimal mode (no planner) `mode` comes only from the reviewer; a prompt-injected attachment could try to flip it. In planned mode `prepareOnly` can only downgrade. There is no deterministic "user said send" check.
12. **Reviewer correctness is untested live.** Tests ([minimal-review.test.ts](../../agents/openai-sdk/scripts/minimal-review.test.ts)) use injected `reviewInvoke`; no real-model evaluation of false approvals/rejections (handover P1 live regression matrix).
13. **Legacy compatibility surface.** `needs_builder`/`stop` decisions and `propose_transaction` remain accepted for older reviewers/CLI; `propose_transaction` after a dry run re-simulates and must not be added back to the reviewed path (handover section 4).
14. **Per-item exclusion uses fresh-fork drop and replay**, not snapshot rollback; extra internal simulations can occur (handover P-later). Reviewer sees exclusions but cannot influence which items are dropped.
