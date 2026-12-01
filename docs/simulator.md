> **Superseded.** This top-level document is historical and no longer matches the code (updated through 2026-12-01). The maintained, code-verified spec is [docs/spec/simulator.md](spec/simulator.md). Content below is retained unchanged for history.

# Transaction Simulator

Runs an `ExecutionIntent` on a local Anvil fork and returns a factual `SimulationReport`.
It reports what *would* happen. It never decides allow/deny, never signs, and never broadcasts.

Two ways to call it:

- **`simulator.simulate(intent)`**: one-shot, on a shared fork that is snapshotted and reverted around every run.
- **`sessions.openSession(intent)`**: step by step, on a fork that belongs to that one request (own process, own
  port, forked at the newest block). The orchestrator uses this; see [Sessions](#sessions-one-fork-per-request).

```
Builder → Resolver → Access + Pre-policy → Simulator → Post-policy → Approval → Wallet
                                           ^^^^^^^^^
```

Code: [`core/src/simulator/`](../core/src/simulator/), shared contracts in [`core/src/domain/`](../core/src/domain/) ·
Tests: [`core/test/unit/simulator/`](../core/test/unit/simulator/), [`core/test/integration/simulator/`](../core/test/integration/simulator/)

```
core/src/domain/
  execution-intent.ts     ExecutionIntent schema + canonical hashExecutionIntent
  simulation-report.ts    SimulationReport schema
core/src/simulator/
  simulator.service.ts    SimulatorService (dispatch by account type), SupervisedSimulator (timeout + fork
                          restart), startSessionRuntime, createSimulatorContainer
  simulator.types.ts      Simulator, SessionSimulator, SimulationSession interfaces
  session-pool.ts         ForkSessionPool: one fork per session, slot cap, timeouts, PID tracking
  simulator.errors.ts     SimulatorError, stable codes and stages
  request-adapter.ts      intent validation, ERC-20 calldata decoding, state-read plan
  report-adapter.ts       facts -> SimulationReport
  chain-fork.ts           RPC client + chain-ID check, snapshot isolation, managed Anvil process
  state-cache.ts          balance, nonce, token and code reads at a pinned block
  eoa/                    EOA executor, EOA simulator, EOA session, failure reasons
  smart-account/          (later phases)
  index.ts                public API
```

## Reproduce in 3 minutes

Needs Node ≥ 22.9 and Foundry (`anvil`). Tested on macOS, Node 24, Anvil 1.9.

```bash
cd core && npm install

# Terminal 1: a source chain to fork (Anvil's default accounts have 10000 ETH)
anvil --port 8545 --chain-id 31337

# Terminal 2: the simulator forks it on port 8546
export SIMULATOR_ENABLED=true SIMULATOR_FORK_URL=http://127.0.0.1:8545 SIMULATOR_CHAIN_ID=31337 SIMULATOR_PORT=8546
npm run sim -- test/fixtures/simulator/native-transfer.json     # exit 0, all steps succeed
npm run sim -- test/fixtures/simulator/second-step-fails.json   # exit 0, step 2 rejected (not_enough_eth), step 3 not_run

# Step by step on a private fork (own port; SIMULATOR_PORT is not used)
npm run sim -- --steps test/fixtures/simulator/second-step-fails.json
```

`--steps` prints `{ fork: { port, pid }, steps: [{ step, report }], stoppedAtStep }`. `steps[N-1].report` covers
steps 1..N; the run stops after the first failed step, like the orchestrator. For `second-step-fails.json` that is
two reports: step 1 succeeds, then step 2 is `rejected` with `not_enough_eth`, and step 3 is never run. The fork is
killed before the command exits. On a simulator error the output also has `error` (code, stage, retryable) and
the exit code is 1.

Expected (trimmed) for `native-transfer.json`:

```json
{
  "requestId": "example-native-transfer",
  "intentHash": "0xb375940b225919bd55c819ea31ba1c96a3abc4432ed561b3ae75cd114282c563",
  "outcome": { "allSucceeded": true, "failedStep": null },
  "steps": [{ "index": 1, "status": "success", "gasUsed": "21000", "estimatedGasCost": "39375000000000" }],
  "accountState": { "native": { "before": "10000000000000000000000", "change": "-1000039375000000000" }, "tokens": [] },
  "checks": { "stateRestored": true, "balanceChangesExplained": true }
}
```

`chain.baseFeePerGas` is the fee of the snapshot block (`chain.blockNumber`). Steps run in the next blocks, so the
charged price is that block's base fee plus the tip: here 0.875 gwei (block 0 used no gas, so the fee fell by 1/8)
+ 1 gwei = 1.875 gwei, i.e. 21000 × 1.875 gwei = `39375000000000` wei. Repeated simulations on one fork give
identical numbers (checked on Anvil 1.9).

`intentHash` is deterministic: the same intent gives the same hash on every machine. Run either example twice and
`accountState.native.before` stays the same, because the fork is reverted after every simulation.

To fork a real network instead, set `SIMULATOR_FORK_URL` to your RPC and `SIMULATOR_CHAIN_ID` to its chain ID
(Sepolia: `11155111`). The fork URL may contain an API key; it is never logged or returned.

## Tests

```bash
cd core
npm run typecheck
npm test                 # all unit tests, no Anvil (integration tests skip themselves)
npm run test:sim-e2e     # real Anvil fork (needs anvil on PATH)
```

## Contract

| Item | Where | Notes |
|---|---|---|
| `ExecutionIntent` | [`contracts/execution-intent.schema.json`](../contracts/execution-intent.schema.json), `domain/execution-intent.ts` | 1–10 steps; only `native_transfer` and exact ERC-20 `transfer(address,uint256)`. Amounts are base-unit decimal strings. |
| `SimulationReport` | [`contracts/simulation-report.schema.json`](../contracts/simulation-report.schema.json), `domain/simulation-report.ts` | Per-step status, gas, account balances before/after, `notices`, `checks`. |
| `hashExecutionIntent(intent)` | `domain/execution-intent.ts` | Keccak-256 over a canonical, domain-separated JSON. `report.intentHash` must equal it. |
| `Simulator.simulate(intent)` | `simulator.types.ts` | One-shot simulation. |
| `SessionSimulator.openSession(intent)` | `simulator.types.ts` | Step-by-step simulation on a private fork; `runStep(N)` returns the report for steps 1..N. |
| `SimulatorError` | `simulator.errors.ts` | Stable `code` + `stage`; `toPayload()` never contains the raw cause. |

```ts
import { createSimulatorContainer, hashExecutionIntent } from './src/simulator/index.js';

const { simulator, sessions, close } = await createSimulatorContainer(config, logger);

// One-shot
const report = await simulator.simulate(intent);
if (report.intentHash !== hashExecutionIntent(intent)) throw new Error('integrity failure');

// Step by step (one private fork for this request)
const session = await sessions.openSession(intent);
try {
  for (let n = 1; n <= session.stepCount; n += 1) {
    const stepReport = await session.runStep(n); // covers steps 1..n
    if (!stepReport.outcome.allSucceeded) break;
  }
} finally {
  await session.close(); // kills the fork
}
await close();
```

Step status meanings: `success` mined and succeeded · `reverted` mined and failed (gas is paid) · `rejected` refused
before mining (no gas) · `not_run` skipped because an earlier step failed. Steps run in order on the same fork, so
step 2 sees step 1's balance and nonce changes.

A failed step's `reasonCode` is one of a fixed list (`eoa/failure-reasons.ts`): `not_enough_eth`, `not_enough_tokens`,
`nonce_mismatch`, `nonce_out_of_range`, `fee_too_low`, `gas_too_low`, `transfer_to_zero_address`, `token_refused`,
`recipient_refused`, `node_refused`, `receipt_timeout`, `out_of_gas_or_unknown`. Node and contract messages are read
only to pick a category and are then discarded: a token controls its own revert text, which can contain prompt
injection. A token can also fake a familiar message, so treat the category as a hint. Consumers should decide on
`status`, not on specific codes; the list may grow.

`notices` are facts worth showing, never a verdict (`SIMULATION_NOTICES` in `report-adapter.ts`). For every token the
report compares what the steps say, what the balance says, and what the `Transfer` events say. **Balances are the
truth**; events can lie and are only used to find tokens and recipient-side effects.

| Notice | Meaning | Example token in the e2e test |
|---|---|---|
| `balance_changes_unexplained` | the account's ETH or tokens moved differently from the steps | EvilToken, LiarToken, SpamToken |
| `eth_change_unexplained` | ETH changed by more or less than sent + gas | |
| `unexpected_token_change` | a named token moved by a different amount than sent | EvilToken (−20.000001), LiarToken (0) |
| `unexpected_token` | a token no step names changed the balance (found via events) | SpamToken's gift |
| `events_disagree_with_balance` | events claim a different change than the balance | LiarToken |
| `recipient_receives_less` | events show the recipient got less (events only) | FeeToken |
| `token_not_contract` | the step's token address has no code; nothing moves | |
| `token_balance_unavailable` | a token balance could not be read | |
| `symbol_hidden` | the symbol was not a plain short name and was dropped | BadSymbolToken |
| `duplicate_symbol` | different token contracts report the same symbol | |
| `recipient_is_contract` / `recipient_is_delegated` / `recipient_is_self` | code runs on receipt / EIP-7702 wallet / sends to itself | |
| `state_not_restored` | the fork could not be verified as restored | |

`checks.balanceChangesExplained` is true only when every balance is readable, ETH equals sent + gas, and every
token moved exactly as the steps say.

## How it works

1. Validate the intent and check the fork's chain ID matches `intent.chainId`.
2. Take an Anvil snapshot (simulations are queued; one at a time per fork).
3. Read balances, nonce, token balances and code at a pinned block.
4. Impersonate the EOA and send each step; stop at the first failure. Decode each receipt's `Transfer` events.
5. Add tokens the events show moving the account's balance, read before (at the pinned block) and after, and build
   the report.
6. Revert the snapshot and verify the state is back to the starting state. If restoration fails, the fork is marked
   unusable and every later call fails closed with `RESTORE_FAILED`.

Impersonation is only used inside the local fork. No private key is used or needed.

### Timeout and fork recovery

`createSimulatorContainer` returns a `SupervisedSimulator` that owns the Anvil process:

| Situation | What the caller gets | What happens to the fork |
|---|---|---|
| Simulation exceeds `SIMULATOR_TIMEOUT_MS` (queue wait + run) | `SIMULATION_TIMEOUT`, retryable | Discarded and restarted on the next call. Killing it guarantees the abandoned run cannot keep changing state; other simulations queued on it fail and can be retried. |
| Snapshot restore failed | `RESTORE_FAILED` | Discarded and restarted on the next call |
| Anvil process died | the next call simply works | Restarted before that call |
| More than `SIMULATOR_MAX_RESTARTS` restarts within `SIMULATOR_RESTART_WINDOW_MS` | `FORK_START_FAILED`, retryable, immediately | No restart until the window passes |
| Invalid intent | `INVALID_INTENT` | Untouched |

Restarts wait `SIMULATOR_RESTART_BACKOFF_MS`, doubling per restart in the window (max 30 s). `container.status()`
returns `{ state, recentRestarts, pid }` for health checks. Fork events are logged with codes only, never URLs or
intent data. Try it: `SIMULATOR_TIMEOUT_MS=1 npm run sim -- test/fixtures/simulator/native-transfer.json` prints
`SIMULATION_TIMEOUT` and exits 1.

## Sessions: one fork per request

`createSimulatorContainer(...).sessions` is a `ForkSessionPool`. Each `openSession(intent)` starts a new Anvil fork
on a port the OS picks, forked at `SIMULATOR_FORK_BLOCK` (default `latest`, so every request sees the newest
chain state). Nothing else ever runs on that fork, and `close()` kills it.

```
openSession(intent) ── spawn anvil --fork-url … --port <free>  ── validate chain, pin start block
  runStep(1)  ── send s1                    ── report for [s1]          (intentHash = hash of steps[0..1])
  runStep(2)  ── send s2 on top of s1       ── report for [s1, s2]      (no replay of s1)
  runStep(3)  ── send s3 on top of s1, s2   ── report for [s1, s2, s3]  (intentHash = hash of the full intent)
close()       ── kill the process, free the port
```

**`runStep(N)` returns exactly what `simulate()` returns for the intent cut to its first N steps** (same
`intentHash`, steps, balances from before step 1 to after step N, gas and notices; only `simulationId` and
`durationMs` differ). The real-Anvil test `session.integration.test.ts` checks this for every step. So a caller can
check each step's report against `hashExecutionIntent(cutIntent(intent, N))`, and the last step's hash equals
`hashExecutionIntent(intent)`.

Rules:

- Steps run once each, in order: 1, 2, 3, … Out of order, repeated, after a failed step, or after an execution
  error → `SESSION_INVALID`.
- `checks.stateRestored` is `true` in session reports: the fork is never shared, so no other simulation can see
  its state, and it is destroyed on close.
- Always call `close()` in `finally`. It is idempotent.
- `session.fork` is `{ pid, port }` of the session's local fork, for tracing (never the upstream URL).
- Try it from the command line: `npm run sim -- --steps <intent.json>` (see [Reproduce](#reproduce-in-3-minutes)).

| Situation | Caller gets | Fork |
|---|---|---|
| `SIMULATOR_MAX_SESSIONS` forks alive | waits up to `SIMULATOR_SESSION_WAIT_MS`, then `SIMULATOR_BUSY` (retryable) | none started; no fallback to the shared fork |
| Opening or one step exceeds `SIMULATOR_TIMEOUT_MS` | `SIMULATION_TIMEOUT` (retryable) | killed; later calls get `SESSION_INVALID` |
| Session alive longer than `SIMULATOR_SESSION_TIMEOUT_MS` | `SIMULATION_TIMEOUT` on the next call | killed even if never closed |
| Fork fails to start | `FORK_START_FAILED` (retryable) | one retry on a new port first |
| `SIMULATOR_MAX_RESTARTS` start failures within `SIMULATOR_RESTART_WINDOW_MS` | `FORK_START_FAILED` immediately | none started |
| Container closed | `SIMULATION_ABORTED` | all killed |
| Invalid or non-EOA intent | `INVALID_INTENT` | none started |

The pool tracks every live fork's PID (`pids()`), and the container kills them on process exit. A host killed with
`SIGKILL` cannot run that hook, so its forks must be cleaned up by the OS or the next deployment.
`container.sessionStatus()` returns `{ activeSessions, waiting, recentStartFailures, closed }`.

Cost: each session pays one Anvil start (under a second against a local chain in the tests; more against a remote RPC, which also
serves each fork's first reads). Keep `SIMULATOR_MAX_SESSIONS` within the RPC provider's rate limits.

## Configuration

All `SIMULATOR_*` variables are listed with defaults in [`core/.env.example`](../core/.env.example).
The simulator is off unless `SIMULATOR_ENABLED=true`; then `SIMULATOR_FORK_URL` and `SIMULATOR_CHAIN_ID` are required.
`SIMULATOR_PORT` is the shared fork's port only; session forks always use OS-picked ports.

| Variable | Default | Used by |
|---|---|---|
| `SIMULATOR_MAX_SESSIONS` | 4 | most session forks alive at once |
| `SIMULATOR_SESSION_WAIT_MS` | 10000 | how long `openSession` waits for a free slot |
| `SIMULATOR_SESSION_TIMEOUT_MS` | 120000 | total lifetime of one session fork |

## Status

Done (EOA is complete): contracts and `intentHash`, managed Anvil fork, snapshot isolation, state reads, EOA
execution, nonce and receipt handling, gas accounting, report generation, runtime config, fixed failure reasons
(mined reverts are replayed read-only on the previous block to find the category), ERC-20 effects from `Transfer`
events, overall timeout and fork restart, per-request session forks with step-by-step runs, and real Anvil tests for native transfers, ERC-20 tokens including six
hostile tokens, recovery from a killed fork, and session reports matching one-shot reports step by step.

The hostile tokens are in [`core/test/fixtures/simulator/contracts/`](../core/test/fixtures/simulator/contracts/);
their bytecode is committed in `tokens.json` so tests need no compiler. To regenerate after editing a contract:
`forge build --contracts core/test/fixtures/simulator/contracts --use 0.8.28`, then copy each artifact's
`bytecode.object` into `tokens.json`.

Next phases: SimpleAccount (ERC-4337), then Kernel session keys (`simulator/smart-account/`). Today any non-`eoa`
account returns `INVALID_INTENT`.
