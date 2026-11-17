# Policy Engine Test Results

Last verified: 17 November 2026

## Commands

From `core/`:

```bash
node --import tsx --test test/unit/policy/policy-validator.test.ts
node --env-file-if-exists=.env --import tsx --test --test-reporter=dot 'test/**/*.test.ts'
node --import tsx test/end-to-end/orchestrator/generate-policy-flow-cases.ts
```

The full repository suite includes the policy tests under `test/unit/policy/`.
The flow generator writes its six executed cases to
`test/end-to-end/orchestrator/ORCHESTRATOR_FLOW_CASES.json`.

## Policy cases covered

Configuration:

- valid user configuration loads;
- invalid unsigned limit values are rejected;
- duplicate blocked-address entries are rejected.
- monthly limits default to an empty list, accept unsigned amounts, and reject duplicates.
- the standalone validator returns `false` with a specific reason for each cap hierarchy violation;

Pre-batch:

- prompt totals are grouped by chain and asset;
- the 24-hour limit includes the full prompt and matching user history;
- the 30-day limit includes the full prompt and matching user, chain, and asset history;
- the exact 30-day boundary is included; older and future transactions are excluded;
- an available history table with no matching monthly transactions contributes zero;
- daily and monthly limits fail closed when transaction history is unavailable;
- a monthly denial stops the orchestrator before the simulator opens.

Pre-policy:

- the engine stops at the first failed check and returns only that reason;
- an unblocked recipient at the exact amount limit returns `{ success: true, reason: "success", policyId: null }`;
- the input request is not mutated;
- any valid recipient not in the blocked list passes;
- a blocked recipient returns `false` with `RECIPIENT_BLOCKED`;
- an amount above the user limit returns `false` with `TRANSACTION_LIMIT_EXCEEDED`;
- Simple and Kernel smart-account types pass;
- autopay enforcement is inactive; an otherwise valid task with an autopay flag passes;
- one blocked task fails the complete multi-task request and identifies its task ID.

Post-policy:

- a successful matching simulation returns `{ success: true, reason: "success", policyId: null }`;
- simulation outcome, step status, restored state, and explained balances are
  trusted and not revalidated by post-policy;
- request ID, chain, account, task count, order, and operation are trusted and
  not revalidated by post-policy;
- gas above the configured maximum returns `false` with `GAS_LIMIT_EXCEEDED`;
- configured daily spending limits are ignored because the V2 check is disabled;

## Latest output

```text
Standalone validator tests: PASS
Six executed flow cases:     PASS (6/6)
Complete regression suite:   PASS
TypeScript type-check:       FAIL (existing reference-resolver.ts ResolutionScope import)
```

The type-check error is in newly pulled resolver code and is unrelated to the
monthly policy; that file was not changed.
