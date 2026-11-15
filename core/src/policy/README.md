# Policy Engine

The policy engine is a deterministic boundary between resolved tool output and
wallet preparation. It never signs, broadcasts, simulates, rewrites a task, or
treats an LLM proposal as user authorization.

## Return contract

Both stages return the same minimal result:

```ts
{ success: true, reason: 'success' }
{ success: false, reason: 'REASON_CODE: Human-readable explanation.' }
```

Every deny or user-approval condition is a failed policy result. Both engines are
fail-fast: the first failed check immediately returns `success=false` with exactly
that check's stable reason code and explanation. Later checks and later tasks are
not evaluated. The engine never rewrites the request, so the orchestrator forwards
its original object after `success=true`.

## Pre-policy checks

Pre-policy runs after name/placeholder resolution and before simulation:

1. **Non-empty batch** — the request must contain at least one task. An empty
   batch fails with `EMPTY_BATCH`.
2. **Maximum batch size** — one request may contain at most ten tasks. A larger
   batch fails with `BATCH_TOO_LARGE`.
3. **Unique task IDs** — every subtask in the final JSON must have a different
   `taskId`. A repeated ID fails with `DUPLICATE_TASK_ID`.
4. **Supported operation** — each task kind must be listed in
   `supportedOperations` in `user-configurables.json`. A disabled or unknown
   operation fails with `UNSUPPORTED_OPERATION`.
5. **Allowed chain** — each task's `chainId` must be present in `allowedChains`.
   An unconfigured chain fails with `UNSUPPORTED_CHAIN`.
6. **Supported account type** — the account must be an EOA (`eoa`), ERC-4337
   Simple Account (`simple`), or ZeroDev Kernel account (`kernel`). Any other
   account type fails with `UNSUPPORTED_ACCOUNT_TYPE`.
7. **Valid selected account** — the selected account must be a valid Ethereum
   address. An invalid value fails with `INVALID_ACCOUNT_ADDRESS`.
8. **Recipient policy** — recipient checks run in this order:
   1. The recipient must be a valid Ethereum address; otherwise the task fails
      with `INVALID_RECIPIENT`.
   2. A recipient in the blocked list fails with `RECIPIENT_BLOCKED`. The
      reason stored with the blocked address is included in the result.
   3. Every other valid recipient address passes. The engine does not check a
      contacts list, known-contract list, or unknown-recipient status.
9. **Maximum per-transaction amount** — when a matching chain-and-asset limit
   exists, the task amount must not exceed it. Exceeding the user's limit
   fails with `TRANSACTION_LIMIT_EXCEEDED`. Equality is allowed. Input structure,
   amount format, and ERC-20 asset validation belong to the orchestrator.
10. **Autopay enabled** — an autopay task is accepted only when autopay is
    enabled in the user configuration. Otherwise it fails with
    `AUTOPAY_DISABLED`.
11. **Autopay account type** — autopay cannot use an EOA because the application
    must not hold an EOA signing key. EOA autopay fails with
    `EOA_AUTOPAY_UNSUPPORTED`; scoped `simple` and `kernel` permissions are
    supported.
12. **Maximum autopay transaction amount** — an autopay amount must not exceed
    the configured autopay limit. Exceeding it fails with
    `AUTOPAY_LIMIT_EXCEEDED`.

The engine intentionally does not validate the LLM JSON Schema. The orchestrator
owns parsing, amount formatting, asset validation, and other structural validation.

## Post-policy checks

Post-policy trusts the simulator output. The simulator and orchestrator are
responsible for simulation success, report correctness, task matching, chain,
account, step count, and step order. Post-policy performs only these user-policy
checks:

1. **Valid maximum gas value** — the reported batch maximum gas cost must be an
   unsigned decimal string so it can be compared safely. An unreadable value
   fails with `INVALID_GAS_REPORT`.
2. **Maximum gas cost** — when a chain gas limit is configured, the reported
    batch maximum must not exceed it. Exceeding the user's limit fails with
    `GAS_LIMIT_EXCEEDED`. Equality is allowed.

The current implementation supports only native and ERC-20 transfers. Swap,
slippage, and token-allowance policy are outside the current scope.

## Batch behavior

Tasks are checked in array order. The first violation immediately returns
`success=false` for the complete batch, and remaining tasks are not checked. Only a
batch with no violations returns `success=true` and `reason='success'`.
Grouping tasks into valid simulation scopes is the orchestrator's responsibility;
post-policy does not revalidate that grouping.

## Configuration

Copy the examples and edit the local files:

```bash
cp config/user-configurables.example.json config/user-configurables.json
cp config/phone-book.example.json config/phone-book.json
```

The real files are gitignored because blocked-address reasons and user preferences
may be private.
Amounts are unsigned decimal strings in atomic units. The phone-book file contains
only blocked addresses.

`config-loader.ts` validates only these trusted local configuration files, not the
LLM proposal.

## Tests

```bash
npm run typecheck
npm test
```
