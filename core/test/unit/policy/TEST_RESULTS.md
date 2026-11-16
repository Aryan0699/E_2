# Policy Engine Test Results

Last verified: 16 November 2026

## Commands

From `core/`:

```bash
npm run typecheck
npm test
```

`npm test` runs the policy tests under `test/unit/policy/`. The complete repository
regression command used for the result below was:

```bash
node --env-file-if-exists=.env --import tsx --test test/*.test.ts test/**/*.test.ts
```

## Policy cases covered

Configuration:

- valid user configuration loads;
- invalid unsigned limit values are rejected;
- duplicate blocked-address entries are rejected.

Pre-policy:

- the engine stops at the first failed check and returns only that reason;
- an unblocked recipient at the exact amount limit returns `{ success: true, reason: "success" }`;
- the input request is not mutated;
- any valid recipient not in the blocked list passes;
- a blocked recipient returns `false` with `RECIPIENT_BLOCKED`;
- an amount above the user limit returns `false` with `TRANSACTION_LIMIT_EXCEEDED`;
- Simple and Kernel smart-account types pass;
- EOA autopay returns `false` with `EOA_AUTOPAY_UNSUPPORTED`;
- one blocked task fails the complete multi-task request and identifies its task ID.

Post-policy:

- a successful matching simulation returns `{ success: true, reason: "success" }`;
- simulation outcome, step status, restored state, and explained balances are
  trusted and not revalidated by post-policy;
- request ID, chain, account, task count, order, and operation are trusted and
  not revalidated by post-policy;
- gas above the configured maximum returns `false` with `GAS_LIMIT_EXCEEDED`;
- configured daily spending limits are ignored because the V2 check is disabled;

## Latest output

```text
TypeScript type-check: PASS
Production build:       PASS
Policy test files:      3 passed, 0 failed
Complete regression:    28 passed, 0 failed
Total duration:         1398.585697 ms
```

The complete regression includes the pre-existing Input Firewall, model
provisioner, and encrypted-vault tests in addition to the policy tests.
