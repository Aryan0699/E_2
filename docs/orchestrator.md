# Orchestrator

Runs one request through the access layer. The model only proposes; the access layer checks; the user approves;
the user's wallet signs. Anything signed must match exactly what was checked and approved, and nothing the model can
see may contain private values.

Code: [`core/src/orchestrator/`](../core/src/orchestrator/) · Tests: [`core/test/unit/orchestrator/`](../core/test/unit/orchestrator/)

```
orchestrator.types.ts    HostContext, Decision, and the dependency interfaces (resolver, access layer, policy engine,
                         simulator session, approval manager, wallet adapter)
orchestrator.result.ts   LLM-facing OrchestratorResult, host-only record, reason-code sanitizers
orchestrator.ts          Orchestrator.run(intent, context)
index.ts                 public API
```

## Flow

```
 LLM ──► MCP tool ──► Orchestrator.run(intent, hostContext)      hostContext = {userId, sessionId, source},
                         │                                       from the host, never from model arguments
  1. RESOLVE (once)      resolver.materializeExecutionIntent ──► resolved intent (validated, frozen)
                         throw ──► internal_error · requestId/chainId changed ──► integrity_failed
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
       f. policyEngine.evaluatePostSimulation(N, cumulative, report) deny ──► post_policy_denied
     finally: session.close()  (the fork is destroyed before approval)
                         │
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
step 1: [access ∥ pre] → open fork → run s1          → hash ✓ → ok ✓ → post ✓
step 2: [access ∥ pre] → run s2 (on top of s1)       → hash ✓ → ok ✓ → post ✓
step 3: [access ∥ pre] → run s3 (on top of s1, s2)   → hash ✓ → ok ✓ → post ✓
close fork → approval(hash of s1..s3) → wallet: s1 → s2 → s3
```

## Rules

- **Fail closed.** Any deny, throw, malformed decision or mismatch stops the run. Nothing later is called.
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
| `access_denied`, `pre_policy_denied`, `post_policy_denied` | `stepIndex`, `reasonCode` |
| `simulation_failed` | `stepIndex`, `failedStep` (step failed) or `errorCode` + `retryable` (simulator failed) |
| `integrity_failed` | `stepIndex` or null, `check`: `request_id`, `chain_id`, `pre_policy_hash`, `report_hash`, `approval_hash` |
| `approval_rejected` | `reasonCode` |
| `execution_succeeded` | `executedSteps` |
| `execution_failed` | `stepIndex`, `executedSteps` (null when unknown), `reasonCode` |
| `internal_error` | `stage`, `stepIndex` |

`hostOnly` is the trusted record (resolved intent, decisions, reports, approval, wallet result, raw error). Keep it
out of model-visible output and logs.

Logs (optional injected pino logger) carry only `requestId`, `stepIndex`, `stage`, `decision`, `reasonCode`,
`errorCode`, `status` and `durationMs`.

## Dependencies

Narrow interfaces in `orchestrator.types.ts`; owners replace the test fakes with real implementations of the same
shape. `simulator` is the simulator container's `sessions` (`SessionSimulator`, see
[simulator.md](simulator.md#sessions-one-fork-per-request)).

## Tests

```bash
cd core
node --import tsx --test test/unit/orchestrator/*.test.ts
```

33 deterministic tests with fakes: call order, concurrent pre-checks, no overlap between steps, every deny and throw
path, integrity checks, partial wallet execution, frozen data, and a leakage test that seeds private values into
every dependency and checks none reach the result or the logs.
