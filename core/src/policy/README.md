# Policy Engine

The policy engine is a deterministic boundary between resolved tool output and
wallet preparation. It never signs, broadcasts, simulates, rewrites a task, or
treats an LLM proposal as user authorization.

## Return contract

Pre-batch, pre-policy, and post-policy return the same minimal result:

```ts
{ success: true, reason: 'success', policyId: null }
{ success: false, reason: 'REASON_CODE: Human-readable explanation.', policyId: 1 }
```

Every deny or user-approval condition is a failed policy result. Each policy call
returns the first failed check with its stable code and explanation. The orchestrator
keeps `run()` all-or-none. For wallet `prepare()`, explicit item denials for blocked recipients,
per-transaction amounts and unsupported operations may be excluded, preserving order and assuming
independence. Other access, chain/account and invalid-data failures block preparation. Aggregate
amount/spending limits check the final executable subset; valid items are never silently removed
just to fit those limits. Post-policy checks the final successfully simulated batch's gas once; a denial prevents
approval and wallet execution. Discarded simulation passes are not checked against the gas
limit. The engine never rewrites the request.

The orchestrator's final `result` also includes a `message` for each pre-batch,
pre-policy, or post-policy denial. Post-policy `failures` retains a single batch denial;
its step index identifies the final cumulative report, not an individually denied item.
These are fixed user-facing messages selected by reason code;
the raw policy reason stays with the host because it may include a private
phone-book note. Denied orchestrator results and each post-policy failure also
carry the same `policyId`. A passing policy call has `policyId: null` because no
single check caused the result.

| Check | Policy ID |
| --- | --- |
| Prompt amount | `1` |
| Rolling 24-hour spending | `2` |
| Rolling 30-day spending | `3` |
| Non-empty request | `4` |
| At most ten tasks | `5` |
| Unique task IDs | `6` |
| Supported operation | `7` |
| Allowed chain | `8` |
| Supported account type | `9` |
| Valid account address | `10` |
| Valid recipient address | `11` |
| Blocked recipient | `12` |
| Maximum transaction amount | `13` |
| Maximum gas cost and gas report validity | `14` |
| Transaction ≤ prompt configuration | `15` |
| Prompt ≤ daily configuration | `16` |
| Transaction ≤ daily configuration without a prompt cap | `17` |
| Rolling 24-hour spending across all user wallets | `24` |
| Rolling 30-day spending across all user wallets | `25` |
| Monthly ≥ daily configuration for one wallet | `26` |
| Monthly ≥ daily configuration across all wallets | `27` |
| Monthly ≥ wallet prompt configuration | `28` |
| Monthly ≥ wallet transaction configuration | `29` |
| Monthly across wallets ≥ wallet daily configuration | `30` |
| Monthly across wallets ≥ wallet prompt configuration | `31` |
| Monthly across wallets ≥ wallet transaction configuration | `32` |
| Daily across wallets ≥ wallet daily configuration | `33` |
| Daily across wallets ≥ wallet prompt configuration | `34` |
| Daily across wallets ≥ wallet transaction configuration | `35` |
| Monthly across wallets ≥ wallet monthly configuration | `36` |

Unavailable history uses the corresponding spending policy ID. IDs `18`–`20`
cover batch evaluation failure, invalid configuration format, and the disabled
post-policy daily-spending scaffold. IDs `21`–`23` are reserved for the
commented-out autopay checks. Unknown codes use `0`.

## Pre-batch policy checks

The orchestrator runs `evaluateBatchLimits` once on the entire resolved request,
before its step loop. Amounts use atomic units and are grouped by chain and asset.

1. **Maximum amount per prompt** — adds every task amount for the same chain and
   asset and compares the sum to the matching `maximumPromptAmounts` setting.
   Above the limit returns `PROMPT_AMOUNT_LIMIT_EXCEEDED`; equality passes.
2. **Rolling 24-hour spending limit** — reads transaction amounts from
   `nowNs - 86,400,000,000,000` through `nowNs`, adds the entire prompt amount
   for the same user, wallet, chain, and asset, and compares with `dailySpendingLimits`.
   Above the limit returns `DAILY_SPENDING_LIMIT_EXCEEDED`; equality passes.
   If a daily limit is configured but the history reader is missing, it returns
   `DAILY_USAGE_UNAVAILABLE`.
3. **Rolling 30-day spending limit** — reads transaction amounts from
   `nowNs - 2,592,000,000,000,000` through `nowNs`, adds the entire prompt amount
   for the same user, wallet, chain, and asset, and compares with `monthlySpendingLimits`.
   Above the limit returns `MONTHLY_SPENDING_LIMIT_EXCEEDED`; equality passes.
   If a monthly limit is configured but the history reader is missing, it returns
   `MONTHLY_USAGE_UNAVAILABLE`. This is exactly 30 rolling 24-hour periods, not a
   calendar month or an IST month boundary. An available history table with no
   matching rows contributes zero prior spending.
4. **Rolling 24-hour spending across wallets** — adds transaction amounts for
   every wallet recorded under the same `userId`, chain, and asset, then adds
   the current prompt once. It compares the result with
   `dailyTransLimitAcrossWallets`. Exceeding the limit returns
   `DAILY_ACROSS_WALLETS_LIMIT_EXCEEDED` (policy ID `24`). Missing or unreadable
   history for a matching configured limit returns
   `DAILY_ACROSS_WALLETS_USAGE_UNAVAILABLE` with the same ID.
5. **Rolling 30-day spending across wallets** — performs the same calculation
   over 30 rolling days using `monthlyTransLimitAcrossWallets`. Exceeding the
   limit returns `MONTHLY_ACROSS_WALLETS_LIMIT_EXCEEDED` (policy ID `25`);
   unavailable history returns `MONTHLY_ACROSS_WALLETS_USAGE_UNAVAILABLE`.

Both across-wallet caps are per chain and asset. An empty array disables that
cap. Pre-batch remains fail-fast: it returns the first failed check.

Any pre-batch failure stops the request before the step loop. The production transaction
table is being built separately; `transaction-history.fixture.ts` is test-only.

## Per-step pre-policy checks

Pre-policy runs for each reached step after resolution and before that step's simulation:

1. **Non-empty batch** — the request must contain at least one task. An empty
   batch fails with `EMPTY_BATCH`.
2. **Batch size** — there is no fixed transaction-count limit. Payload, model-token,
   execution-time and configured monetary/gas limits still apply.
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
      stored phone-book reason is available only in the raw policy result; the
      orchestrator's final result uses a fixed blocked-recipient message.
   3. Every other valid recipient address passes. The engine does not check a
      contacts list, known-contract list, or unknown-recipient status.
9. **Maximum per-transaction amount** — when a matching chain-and-asset limit
   exists, the task amount must not exceed it. Exceeding the user's limit
   fails with `TRANSACTION_LIMIT_EXCEEDED`. Equality is allowed. Input structure,
   amount format, and ERC-20 asset validation belong to the orchestrator.

Autopay enforcement is currently inactive. Its enabled, account-type, and
maximum-amount checks are commented out until the orchestrator carries autopay
requests and verifies scoped permissions.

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

### User policy HTTP API

The HTTP server stores policies in `user_policy_configs` in the existing encrypted
application database (`APP_DB_PATH`, default `core/data/app.db`). Each row is keyed
by `(user_id, wallet_address)`. The API takes both from the authenticated session; callers
cannot choose either ID in a policy request. Migration 16 creates the table, and
migration 17 adds the wallet key; migration 29 names the column `wallet_address`
without changing saved rows. A local build previously used version 28 for this
rename; startup reconciles that exact schema with the wallet-handoff version 28
before running the normal migrations. Older rows retain the wallet address derived from their
old user ID. A reserved `wallet_address = '*'` row stores
the user-wide limits; real wallet policy rows use wallet addresses. Current
sign-in supplies the account's stable user ID and the linked wallet address.

- `GET /policy` requires a user session and returns `{ "policy": null }` until
  that user has saved a policy for the authenticated wallet. Afterwards it returns
  that wallet's saved policy, excluding the inactive autopay field.
- Before either policy PUT route can save, the signed-in user calls
  `POST /policy/unlock` with `{ "password": "..." }`. The server checks the
  account password using the same lockout rules as login and returns
  `{ "expiresAt": <epoch milliseconds> }` with `Cache-Control: no-store`.
  The unlock belongs to that signed-in `authSessionId` (created at wallet sign-in,
  separate from a conversation's `chatSessionId`), covers both wallet and
  across-wallet changes, and expires five minutes after verification. Saves
  never extend it. A write without a valid unlock returns HTTP 423 with
  `POLICY_PASSWORD_REQUIRED`; the existing policy stays unchanged. Logout or
  server restart clears the unlock. GET routes do not require it.
- Every policy is optional. The first `PUT /policy` may set just one field;
  missing fields default to empty arrays. Empty `supportedOperations` permits the
  existing transfer operations; `contract_call` always requires explicit inclusion.
  For contract calls, recipient/amount checks cover the direct target, attached ETH,
  and unambiguous scalar inputs identified by model-supplied parameter tags. Unknown
  semantics are logged `not_evaluated` and skipped; approvals and untagged/internal
  effects are not enforced. See `docs/execution.md` for the best-effort tagging contract.
  Empty `allowedChains`
  imposes no user-configured restriction, and an empty limit
  array means no cap of that kind. Amounts are decimal strings in atomic units.
- `allowedChains` stores numeric chain IDs used by pre-policy checks. Optional
  `customChains` entries store a display name and its matching `chainId` in the
  same `policy_json` row. Each custom chain ID must also be in `allowedChains`.
  Removing an allowed chain removes its saved custom name. No new table is used.
- Later `PUT /policy` requests may contain only changed fields. The server merges
  them with the stored policy and validates the complete candidate, including the
  cap relationships listed below. A valid update returns HTTP 200 with
  `{ "success": true, "policy": ... }`.
- A cap relationship violation returns HTTP 422 with
  `{ "success": false, "reason": "...", "policyId": 19 }` (or the relevant
  relationship policy ID). The previous row remains unchanged. Invalid JSON
  shapes return HTTP 400 through the shared HTTP error handler.
- Autopay cannot be set through this API while its permission flow is inactive.
  Saved policies include the disabled value internally.
- `GET /policy/across-wallets` returns `{ "limits": null }` before the user
  configures any user-wide limits. `PUT /policy/across-wallets` accepts partial
  updates to `dailyTransLimitAcrossWallets` and
  `monthlyTransLimitAcrossWallets`. Each is an array of
  `{ "chainId": 1, "asset": "native", "amount": "100" }` entries. The first
  update defaults omitted arrays to empty; later updates preserve them.
  These settings are shared by all wallets under the authenticated `userId`
  and stored in `user_policy_configs` with reserved `wallet_address = '*'`.
  Migration 19 moves any earlier user-wide rows from the separate limits table
  into this table and removes that table. Duplicate limits
  for a chain and asset return HTTP 422 without changing the saved row.
  A matching monthly limit below the daily limit also returns HTTP 422 with
  policy ID `27`; the previous row stays unchanged.

The orchestrator policy adapter reads the saved policy with
`getUserPolicy: userPolicyStore.get`. The trusted host context supplies both
`userId` and the resolved transaction account address; the adapter reads that pair once per resolved intent and
uses unrestricted user settings if it has no policy. Rolling spending queries also include
both IDs. Database-backed adapters must also receive
`getAcrossWalletLimits: acrossWalletPolicyStore.get` so user-wide caps are checked.
The transaction proposal runtime reads these same saved settings from the
application database. The Permissions page accepts native amounts in ETH and
converts them to wei before calling the policy API. Token limits use base units.
Rolling spending checks read confirmed transfers from `trxn_status`, joined to
the trusted execution reference and account in `simulation_results`. Those
tables store millisecond timestamps; the repository converts the policy's
nanosecond window bounds to milliseconds before querying.
For confirmed rows migrated from older execution tables, the spending reader
recovers the original transfer value from the stored handoff request.

The legacy local files remain available for CLI runs and test fixtures:

Copy the examples and edit the local files:

```bash
cp config/user-configurables.example.json config/user-configurables.json
cp config/phone-book.example.json config/phone-book.json
```

The real files are gitignored because blocked-address reasons and user preferences
may be private.
Amounts are unsigned decimal strings in atomic units. The phone-book file contains
only blocked addresses.

`config-loader.ts` validates the trusted local files and saved HTTP policy values,
not the LLM proposal.

`policy_validator.ts` checks cap relationships for the same chain and asset and
returns `{ success: false, reason: 'CODE: explanation' }` on the first violation:

1. `maximumTransactionAmounts` must be no greater than `maximumPromptAmounts`
   when both are configured.
2. `maximumPromptAmounts` must be no greater than `dailySpendingLimits` when
   both are configured.
3. If no prompt cap is configured for that chain and asset,
   `maximumTransactionAmounts` must be no greater than `dailySpendingLimits`
   when both are configured.
4. For a wallet, `monthlySpendingLimits` must be at least `dailySpendingLimits`
   when both are configured for the same chain and asset (policy ID `26`).
5. Across wallets, `monthlyTransLimitAcrossWallets` must be at least
   `dailyTransLimitAcrossWallets` for the same chain and asset (policy ID `27`).
6. A wallet's monthly limit must also be at least its per-prompt limit (policy ID `28`)
   and its per-transaction limit (policy ID `29`) when matching limits are configured.
7. The across-wallet monthly limit must be at least each wallet's matching daily
   (policy ID `30`), per-prompt (policy ID `31`), and per-transaction limit
   (policy ID `32`).
8. The across-wallet daily limit must be at least each wallet's matching daily
   (policy ID `33`), per-prompt (policy ID `34`), and per-transaction limit
   (policy ID `35`).
9. The across-wallet monthly limit must be at least each wallet's matching
   monthly limit (policy ID `36`). Both policy PUT routes check these relationships
   against all saved wallets for the authenticated user before committing an update.

Equal caps pass. A missing cap is not treated as zero. Token addresses match
case-insensitively. The HTTP policy service calls these validators on the merged
candidate before saving. The config loader and transaction policies do not call them.

## Tests

```bash
npm run typecheck
npm test
node --import tsx test/end-to-end/orchestrator/generate-policy-flow-cases.ts
```

The six-case output is in `test/end-to-end/orchestrator/ORCHESTRATOR_FLOW_CASES.json`. It includes
the input configuration, each policy decision, each reached simulator fixture report,
and the database's two JSON columns, `raw_json` and `final_json`.
