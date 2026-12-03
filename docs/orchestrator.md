> **Superseded.** This top-level document is historical and no longer matches the code (updated through 2026-12-01). The maintained, code-verified spec is [docs/spec/orchestrator.md](spec/orchestrator.md). Content below is retained unchanged for history.

# Orchestrator

Runs one request through the access layer. The model only proposes; the access layer checks; the user approves;
the user's wallet signs. Anything signed must match exactly what was checked and approved, and nothing the model can
see may contain private values.

Code: [`core/src/orchestrator/`](../core/src/orchestrator/), storage in
[`core/src/repositories/orchestrator-runs/`](../core/src/repositories/orchestrator-runs/) ·
Tests: [`core/test/unit/orchestrator/`](../core/test/unit/orchestrator/),
[`core/test/unit/repositories/`](../core/test/unit/repositories/)

```
core/src/orchestrator/
  orchestrator.types.ts      HostContext, Decision, and the dependency interfaces (resolver, access layer, policy
                             engine, simulator session, approval manager, wallet adapter)
  orchestrator.result.ts     LLM-facing OrchestratorResult, host-only record, reason-code sanitizers
  orchestrator.ts            Orchestrator.prepare(intent, context) and Orchestrator.run(intent, context)
  orchestrator.trace.ts      RunTracer: structured trace lines through the shared logger
  simulation-summary.ts      per-step view of the simulation (what each step did on its own, plus totals; host only)
  simulation-digest.ts       the model's view of the simulation: statuses and codes only
core/src/domain/transaction-request.ts   unsigned transaction per step, for the user's wallet
                                         (contract: contracts/transaction-request.schema.json)
  adapters/
    policy-engine.adapter.ts fits the policy engine (core/src/policy) to the PolicyEngine interface
  index.ts                   public API
core/src/repositories/orchestrator-runs/
  orchestrator-runs.repository.ts   save / get / list runs in the simulation_results table
  run-json.ts                       toJsonString / fromJsonString for the JSON columns
core/scripts/orchestrate.ts         npm run orchestrate: end-to-end development run
```

## Status

| Part | State |
|---|---|
| Orchestrator, tracing, run storage | Done |
| Simulator (per-request session forks) | Done, real ([simulator.md](simulator.md)) |
| Policy engine | Real (`core/src/policy`), through the adapter below |
| `prepare()` handoff to the user's wallet | Done: checks, unsigned requests and an LLM-safe digest; frontend approval/send and backend verification are implemented |
| Live agent intent builder | Done in `propose_transaction`/`simulate_transaction`; the signed-in wallet overrides any model account |
| Resolver and access layer | Live chat resolves placeholders at the agent tool gate; the inner resolver passes validated values through and its access layer currently allows every step |
| Policy composition | Engine exists, but the MCP host still reads file policy/phone-book configuration rather than the SQLite settings exposed by the UI; history-backed limits are incomplete |
| Approval manager and wallet adapter for `run()` | Development CLI only; the product path uses `prepare()` and the browser wallet |

## Two entry points

Both run the same checks (steps 1–2 below) and differ only in what happens after them:

| | `prepare(intent, context)` | `run(intent, context)` |
|---|---|---|
| Use when | the **user** holds the keys (browser or mobile wallet): the normal case | the **host** can approve and sign in-process (a server-owned wallet, the local development wallet) |
| A step fails in simulation | removed; the remaining steps are checked again from scratch (see below) | the run stops (`simulation_failed`): all or nothing |
| After the checks | builds the handoff and stops with `awaiting_signature` | `approvalManager` → `walletExecutionAdapter` (steps 3–5) |
| Signs anything | never | through the wallet adapter |
| Model gets | `awaiting_signature`, `ticketId`, `stepCount` and a simulation digest (codes only) | the final status |
| Host gets | `hostOnly.handoff`: `intentHash`, `chainId`, `simulatedBlock`, `account`, `transactionRequests[]`; stores it as an execution ticket ([execution.md](execution.md)) | approval and wallet result |

A user's wallet lives in their browser or device and cannot be driven from the backend, so with `prepare()` the
approval, signing and sending happen in the client. The client shows the user what they are signing, the user
approves exactly `intentHash`, and the wallet sends `transactionRequests` one by one, in order, unchanged. Each
request is plain JSON ([`contracts/transaction-request.schema.json`](../contracts/transaction-request.schema.json)):
`stepIndex`, `chainId`, `from`, `to`, `value`, `data`, plus `gas`, `nonce` and fees only when the intent fixes them.
They are built from the fields every step shares, never from the step kind, so new step kinds need no change.

## Flow

```
 LLM ──► MCP tool ──► Orchestrator.run(intent, hostContext)      hostContext = {userId, sessionId, source},
                         │                                       from the host, never from model arguments
  1. RESOLVE (once)      resolver.materializeExecutionIntent ──► resolved intent (validated, frozen)
                         throw ──► internal_error · requestId/chainId changed ──► integrity_failed
                         │
     PRE-BATCH (run only) policyEngine.evaluatePreBatch(resolved intent)
                         deny ──► pre_policy_denied {stepIndex: null, reasonCode}
                         │
  2. FOR N = 1..steps    (strictly one after another)
       a. Promise.allSettled ─┬─ accessLayer.checkStep(N)
                              └─ policyEngine.evaluatePreSimulation(N)
          deny ──► access_denied / pre_policy_denied · throw ──► internal_error
       b. cumulative = resolved intent with steps 1..N
          pre-policy intentHash given and ≠ hash(cumulative) ──► integrity_failed
       c. session.runStep(N)      (session opened on first use: one private fork for this request;
                                   step N runs on top of steps 1..N-1, no replay)
          SimulatorError ──► simulation_failed {errorCode, retryable}
       d. report.intentHash ≠ hash(cumulative) ──► integrity_failed
       e. report.outcome.allSucceeded false ──► simulation_failed {failedStep}
       f. Only after the final step: policyEngine.evaluatePostSimulation(N, cumulative, report)
          deny ──► post_policy_denied {failures}; no handoff, approval or execution
     finally: session.close()  (the fork is destroyed before approval)
                         │
  prepare() only: a simulation failure or explicit item policy denial is removed, and 2 resumes on the same fork:
     reuses the longest unchanged successful prefix via `session.rewindTo(prefixLength, candidate)` (restoring and recreating the Anvil checkpoint), executes only the remaining suffix, and rechecks final policies. Repeats until every remaining step passes.
     Aggregate amount/spending limits then check that final candidate; a denial stops the whole batch.
  prepare() stops here:
     HANDOFF  hostOnly.handoff = {intentHash: hash(checked intent), chainId, simulatedBlock, account,
                                  transactionRequests (one per remaining step), plan}
          ──► awaiting_signature {ticketId, stepCount, droppedSteps, simulation digest}

  run() continues:
  3. fullIntentHash = hash(resolved intent)   (= the last step's hash)
  4. approvalManager.requestApproval({resolvedIntent, intentHash: fullIntentHash, reports})
          rejected ──► approval_rejected · approval.intentHash ≠ fullIntentHash ──► integrity_failed
  5. walletExecutionAdapter.execute(resolved intent, approval)   real chain, one transaction per step, in order
          ──► execution_succeeded {executedSteps}
          ──► execution_failed {stepIndex, executedSteps, reasonCode}   mined steps cannot be undone
```

Example for 3 steps:

```
resolve
pre-batch policy on s1..s3
step 1: [access ∥ pre] → open fork → run s1          → hash ✓ → ok ✓
step 2: [access ∥ pre] → run s2 (on top of s1)       → hash ✓ → ok ✓
step 3: [access ∥ pre] → run s3 (on top of s1, s2)   → hash ✓ → ok ✓ → post ✓
close fork → approval(hash of s1..s3) → wallet: s1 → s2 → s3
```

## Removing failed steps (prepare only)

When the user's wallet signs, a proposal whose step N would fail on chain is not thrown away: `prepare()` removes
that step and checks the remaining ones again **from scratch**, because removing a step changes the state later
steps run on and the totals the policies judge. The user then approves the reduced request (its own hash) and sees
which steps were removed and why. The orchestrator does this without LLM rebuilds. The chat host separately
reviews whether construction matched intent before `execute_txn` publishes the stored simulation; see
[the minimal runtime](../agents/openai-sdk/src/minimal/README.md).

The current branch uses the same fresh-candidate strategy as `single_agent_withReviewer`, retaining the newer
session/account/chain and report-order integrity checks. Native self-transfers, ERC-20 transfers, delegated recipients
and arbitrary contract calls are not excluded just because an earlier item was removed. They must pass simulation
and policy again on the reduced candidate. Explicit dependencies and all-or-none intent remain reviewer concerns.
Original item numbers and reasons survive through review, stored tickets, previews and wallet display.

```
[1,2,3,4,5]  → step 4 fails (not_enough_eth) → remove 4
[1,2,3,5]    → every check and a fresh simulation again → all pass → handoff
```

| Removed | Not removed: the run stops as before |
|---|---|
| a step the simulation says would fail (`simulation_failed` with a `failedStep`) | an access, chain/account-wide or invalid-policy-data denial |
| explicit item rules: `recipient_blocked`, `transaction_limit_exceeded`, `unsupported_operation` | an aggregate amount/spending/gas denial; valid items are not removed just to fit a limit |
| | a simulator error (`errorCode`, possibly retryable) or an integrity failure |
| | the last remaining step (nothing would be left) |
| | any step of a request that pins nonces (they must stay consecutive) |

- Every step number reported (result, digest, `droppedSteps`, a later deny) is the **proposal's** number.
- `hostOnly.handoff.plan` = `{ originalStepCount, keptSteps, droppedSteps }`: `keptSteps[i]` is the proposal's
  number of transaction request i+1. Each dropped step keeps what it was (`to`, `value`, `data`) and what the
  simulation said (`simulated`: status, gas), so the app can show every proposed step's result in order. It is
  stored once, in the run's `final_json`; the ticket reads it from there. The model gets only `stepIndex` and
  `reasonCode` of each dropped step.
- `hostOnly.droppedSteps` keeps each removed step with the report that showed the failure.
- `run()` never removes steps: a server-signed request stays all or nothing.
- Try it on a local chain: `test/fixtures/orchestrator/three-transfers-middle-fails.json` sends 0.1, 0.5 and
  0.05 ETH from `0x7E5F…5Bdf` (private key `0x…01`, public, local only). Fund that account with 0.3 ETH first
  (`cast send … 0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf --value 0.3ether`); step 2 is then removed with
  `not_enough_eth`. Anvil's own dev accounts (e.g. `0xf39F…2266`) cannot be used for this: the simulator's fork
  gives them 10000 ETH again, whatever their balance on the source chain.
- Steps that only make sense together (an approval and the swap that uses it) are not linked yet: if the swap fails
  and is removed, the approval still passes and is kept. Mark such groups before relying on this for them.

## Rules

- **Fail closed.** Aggregate denials stop the batch. Only explicit item policy denials can be excluded by `prepare()`. Batch gas post-policy runs once after
  the final candidate's steps succeed; a denial prevents approval and wallet execution. Unexpected errors,
  simulator failures and integrity mismatches stop the run.
- **Decide on outcome only.** The orchestrator reads `outcome.allSucceeded`, `outcome.failedStep` and `intentHash`.
  Step reason codes and notices go to post-policy untouched; their vocabulary may grow.
- **Bind to hashes.** Each step's report must carry the hash of steps 1..N. Approval and the wallet are bound to the
  hash of the full intent, never to a per-step hash.
- **Freeze shared data.** The resolved intent and every report are deep-frozen, so one dependency cannot change
  what the next one sees.
- **Reason codes are codes.** Anything that is not `^[a-z][a-z0-9_]{0,63}$` becomes `invalid_reason_code`.

## Result

`run()` returns `{ result, hostOnly }`.

`result` is safe to give to the model: a status, `requestId`, `stage`, step index, counts and stable codes only.
Never addresses, amounts, calldata, resolved references, error messages or simulator internals.

| `status` | Extra fields |
|---|---|
| `access_denied`, `pre_policy_denied` | `stepIndex`, `reasonCode`; pre-batch denial has `stepIndex: null` |
| `post_policy_denied` | final report's `stepIndex` and `reasonCode`, plus a single batch denial in `failures` |
| `simulation_failed` | `stepIndex`, `failedStep` (step failed) or `errorCode` + `retryable` (simulator failed) |
| `integrity_failed` | `stepIndex` or null, `check`: `request_id`, `chain_id`, `pre_policy_hash`, `report_hash`, `approval_hash` |
| `awaiting_signature` | `prepare()` only. `ticketId` (the run's `runId`), `stepCount` (remaining steps), `droppedSteps` (`stepIndex`, `reasonCode` of each removed step), `simulation`: `allSucceeded`, `failedStep`, `balanceChangesExplained`, `notices` (codes), per step `stepIndex`, `kind`, `status`, `reasonCode` |
| `approval_rejected` | `reasonCode` |
| `execution_succeeded` | `executedSteps` |
| `execution_failed` | `stepIndex`, `executedSteps` (null when unknown), `reasonCode` |
| `internal_error` | `stage`, `stepIndex` |

`hostOnly` is the trusted record (resolved intent, decisions, reports, approval, wallet result, raw error). Keep it
out of model-visible output and logs.

## Where the data goes

| Output | Audience | Holds | Private values? |
|---|---|---|---|
| `result` (returned by `run()`) | the model | status, stage, step index, counts, stable codes | never |
| logs (shared logger) | operators | ids, stages, decisions, codes, durations, fork pid/port, the `result` | never (unless `ORCHESTRATOR_LOG_RAW`, development only) |
| `hostOnly` (returned by `run()`) | the host | resolved intent, decisions, reports, per-step summary, approval, wallet result, error | yes |
| `simulation_results` table (encrypted) | the host, and the user it belongs to | request as received, resolved request, final report, `hostOnly`, `result` | yes |
| approval screen | the user | what they are about to sign, from the resolved intent and reports | yes, by design |

## Tracing

The orchestrator logs through the shared logger in [`core/src/logger`](../core/src/logger/logger.ts)
(`getLogger().child({ module: 'orchestrator' })`), unless the host injects its own (`logger`) or turns logging off
(`logger: null`). Every line carries a `runId` (new per `run()` call, also in `hostOnly.runId`) and the `requestId`,
so one run can be followed end to end, even when the same request is retried:

```
run started
stage started resolve                     (debug)
stage finished resolve allow 1ms
stage started access 1 / pre_policy 1     (debug, concurrent)
stage finished access 1 allow 0ms
stage finished pre_policy 1 allow 0ms
stage started simulate 1                  (debug)
simulation session opened forkPid forkPort 135ms
stage finished simulate 1 allow 197ms
… steps 2..N …
stage started post_policy N → stage finished post_policy N allow  (final batch gas check)
simulation session closed 3ms
stage started approval → stage finished approval allow
stage started execute → stage finished execute allow
run finished status=execution_succeeded
run output (llm)                          result = the exact LLM-facing result
run output (raw, private)                 (warn; only with ORCHESTRATOR_LOG_RAW=true) raw = the host-only record
```

Every started stage is finished, including on deny and error paths (`decision: deny` with `reasonCode`, or
`decision: error` with `errorCode` for simulator failures). Allowed fields: `runId`, `requestId`, `stepIndex`,
`stage`, `decision`, `reasonCode`, `errorCode`, `status`, `durationMs`, the local fork's `forkPid`/`forkPort`, and
`result` (the LLM-facing result, which holds only statuses, codes and step indexes). By default, never addresses,
amounts, calldata, reference values, report contents or error messages; the tests check this.

**Raw output.** `ORCHESTRATOR_LOG_RAW=true` (or `logRawOutput: true`) adds one `run output (raw, private)` line
with the host-only record: resolved intent with real addresses and amounts, every decision, simulation reports,
approval and wallet result. It is serialized like the `simulation_results` table (bigints as strings, errors reduced
to name/code/stage, so error messages still never appear). It is off by default and **refused when
`NODE_ENV=production`**: the logs are plain text, while `simulation_results` keeps the same record encrypted.

Levels: `info` shows outcomes (finished stages, session open/close, run start/finish); `debug` adds every stage start.
Set `LOG_LEVEL=debug LOG_PRETTY=true`, or use `npm run orchestrate -- --trace`.

## Dependencies

Narrow interfaces in `orchestrator.types.ts`; owners replace the test fakes with real implementations of the same
shape. `simulator` is the simulator container's `sessions` (`SessionSimulator`, see
[simulator.md](simulator.md#sessions-one-fork-per-request)).

## Policy engine

`createPolicyEngineAdapter(...)` plugs in the policy engine from `core/src/policy`. It accepts fixed policy/phone-book
values for CLI/tests or database lookup callbacks for an authenticated host. The current MCP composition still uses
the fixed file path; connecting it to the HTTP policy repositories is a release requirement.

- **Pre-batch, once:** all resolved steps are summed by chain and asset before the loop. The configured maximum
  prompt amount, rolling 24-hour spending limit, and rolling 30-day spending limit are checked. A denial returns
  only a stable reason code to the model, with `stepIndex: null`; the full decision stays with the host. Daily and
  monthly limits require a transaction history reader. The test suite uses one dummy SQLite transaction table;
  production history integration is still pending. The current MCP host supplies no history reader, so configured
  rolling limits fail closed as unavailable.
- **Pre-policy, step N:** step N is checked as a one-task batch (recipient blocked list, per-transaction limit,
  chain, operation, account type, autopay). Every one of those rules is per task.
- **Post-policy, step N:** the report for steps 1..N is checked (maximum gas cost), so the last step checks the
  whole batch.
- **Steps become tasks:** `taskId` = `step-N`; for ERC-20 the recipient and amount are decoded from the calldata
  and the token is `step.to`.
- **Codes only:** the engine returns `"CODE: message"`. The orchestrator gets only the lowercased code (e.g.
  `recipient_blocked`); the message can contain private notes (e.g. why an address is blocked), so it goes only to
  the host-only `onDecision` callback.
- **Every failure is a deny for now.** The engine marks some findings as needing user approval rather than a deny
  (`TRANSACTION_LIMIT_EXCEEDED`, `AUTOPAY_LIMIT_EXCEEDED`, `GAS_LIMIT_EXCEEDED`), but its result carries no
  severity yet, so the orchestrator fails closed. Once the engine exposes severity, these can continue to approval
  with a warning instead.

## Storing runs

After `run()` returns, the host stores the run with `saveOrchestratorRun({ run, raw, context })` from
[`core/src/repositories/orchestrator-runs`](../core/src/repositories/orchestrator-runs/). The orchestrator itself has
no database code. Migration 24 renamed the encrypted run table from `orchestrator_runs` to `simulation_results`:

| Column | Holds |
|---|---|
| `id` | the run's `runId` (same as in the trace logs); primary key, written once |
| `user_id`, `session_id` | from the trusted host context |
| `request_id`, `status` | from the result, for lookups |
| `intent_hash` | the full intent hash when all steps were simulated; null if the run stopped earlier |
| `raw_json` | the intent exactly as received (may still hold references) |
| `final_json` | the final LLM-facing result in `result`, plus the host-only record: resolved intent, every decision, every step report, approval, wallet result |
| `created_at` | unix milliseconds |

`raw_json` and `final_json` are the table's only JSON columns. The repository reads the LLM-facing result from
`final_json.result`, the resolved intent from `final_json.resolvedIntent`, and the last report from
`final_json.steps`. The host must send only `final_json.result` to the LLM; the rest of `final_json` is private.

`final_json.simulation` adds a per-step summary built by the orchestrator (`buildSimulationSummary`): the simulator
runs each step once on one fork and its report for step N covers steps 1..N, so the summary splits that into each
step's own effect (status, gas, ETH and token change; step N's change = balance after N − balance after N−1) plus
the totals.

The JSON columns are checked with `json_valid` by the database. `toJsonString` / `fromJsonString` do the
conversion: bigints become decimal strings, `undefined` is dropped, and errors are reduced to `{ name, code, stage }`
(messages and causes are never stored, since they can hold RPC URLs or token-chosen text). Reading:
`getOrchestratorRun(id)` and `listOrchestratorRunsForUser(userId, limit)` (newest first) return the row with its
JSON parsed. `final_json` and `raw_json` hold the user's real addresses and amounts: show them to that user, never
to the model.

## Try it end-to-end

`npm run orchestrate` runs the real orchestrator, policy engine and session forks for one intent. The parts that
do not exist yet are development stand-ins: the resolver passes the intent through, access allows every step,
approval is a y/n prompt on the terminal, and the wallet signs with `DEV_WALLET_PRIVATE_KEY` on a **local chain
only** (loopback RPC, chain 31337).

```bash
# Terminal 1: the chain (Anvil's default accounts have 10000 ETH)
anvil --port 8545 --chain-id 31337

# Terminal 2
cd core
export SIMULATOR_ENABLED=true SIMULATOR_FORK_URL=http://127.0.0.1:8545 SIMULATOR_CHAIN_ID=31337
export DEV_WALLET_PRIVATE_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80  # Anvil test key #0, public
cp test/fixtures/orchestrator/user-configurables.local.json config/user-configurables.json
cp test/fixtures/orchestrator/phone-book.local.json config/phone-book.json

npm run orchestrate -- test/fixtures/orchestrator/two-transfers.json       # asks y/n, then 2 txs → execution_succeeded
npm run orchestrate -- test/fixtures/orchestrator/blocked-recipient.json   # pre_policy_denied at step 2, recipient_blocked
npm run orchestrate -- test/fixtures/orchestrator/over-limit.json          # pre_policy_denied, transaction_limit_exceeded
npm run orchestrate -- --prepare test/fixtures/orchestrator/two-transfers.json   # awaiting_signature; prints the unsigned requests
```

`--prepare` stops at the handoff, as the real flow does when the user's own wallet signs: it prints the unsigned
transaction requests to stderr (marked `HOST ONLY`) and never approves or sends anything, so it needs no
`DEV_WALLET_PRIVATE_KEY`.

The local policy config allows chain 31337 with a 2 ETH per-transaction limit and blocks one address; the
`config/*.json` copies are gitignored. `--policy <file>` and `--phone-book <file>` point elsewhere. `--yes` approves
without asking. Every run is stored in `simulation_results` and its id printed; with `--prepare` its execution ticket too (the
database key is kept in the OS keyring; set `APP_DB_PATH` to use another file). `--trace` prints the full trace (debug, pretty) to stderr.
`--host-record <file>` writes the host-only record (resolved intent, decisions, reports, approval, wallet result) to a file readable only by you; it
contains real addresses and amounts. Without a terminal and without `--yes`, approval is rejected
(`no_interactive_approver`). stdout carries only the LLM-facing result; stderr shows the approval screen, the
logs (including the wallet's mined transactions) and, marked `HOST ONLY`, the policy engine's full messages. Those
messages are printed for the developer but never logged, because they can contain private notes.

## Tests

```bash
cd core
node --import tsx --test test/unit/orchestrator/*.test.ts test/unit/repositories/*.test.ts
npm test        # everything
```

68 deterministic tests, no chain needed:

- **Orchestrator (43):** call order, concurrent pre-checks, no overlap between steps, every deny and throw path,
  integrity checks, partial wallet execution, frozen data, the per-step summary, and a leakage test that seeds
  private values into every dependency and checks none reach the result or the logs. Trace tests check the full line
  order of a run, that every started stage is finished on every deny and error path, that every line has the runId,
  and the raw-output switch.
- **Policy adapter (9):** runs the real policy engine, including a blocked recipient whose private note must not
  reach the result.
- **Simulation summary (4):** per-step ETH and token changes add up to the totals.
- **Run storage (12):** a real encrypted database file: JSON round-trips, all columns for successful, partial and
  failed runs, write-once, per-user listing, and the database's own JSON checks.
