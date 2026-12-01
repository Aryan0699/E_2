# Policy engine

## 1. Purpose & scope

The policy engine is a set of deterministic, synchronous functions that check a resolved transaction request against
the user's configured limits. It never signs, simulates or rewrites a request. It has three evaluation stages:
- **pre-batch** (`evaluateBatchLimits`): whole-prompt amount limits, plus rolling 24 h / 30 d spending per wallet and across wallets.
- **pre-policy** (`evaluatePrePolicy`): per-task structural and recipient rules, plus the per-transaction limit.
- **post-policy** (`evaluatePostPolicy`): the gas limit, checked against the simulation report.

All stages return the same `PolicyCheckResult {success, reason, policyId}`. The module also holds the zod config
schemas and loaders (local JSON files and the DB/HTTP policy), and a cap-hierarchy validator used by the HTTP policy service.
The orchestrator reaches the engine through `createPolicyEngineAdapter` ([orchestrator.md §4.7](orchestrator.md#47-adapterspolicy-engineadapterts)).

| File | Lines | Role |
|---|---|---|
| [index.ts](../../core/src/policy/index.ts) | 7 | Barrel. Also re-exports `repositories/policy-usage.repository.js` |
| [policy.types.ts](../../core/src/policy/policy.types.ts) | 167 | Request, config, phone-book, report and result types. `ACCOUNT_TYPES`, `OPERATION_KINDS` |
| [policy.utils.ts](../../core/src/policy/policy.utils.ts) | 107 | `POLICY_IDS`, address/uint helpers, `finding`, `checkResult` |
| [pre-policy.ts](../../core/src/policy/pre-policy.ts) | 125 | `evaluatePrePolicy`. Autopay check commented out |
| [post-policy.ts](../../core/src/policy/post-policy.ts) | 116 | `evaluatePostPolicy` (gas). Disabled daily-spending scaffold, `recordCommittedSpending` |
| [batch-limits.ts](../../core/src/policy/batch-limits.ts) | 119 | `evaluateBatchLimits`, across-wallet daily/monthly checks |
| [config-loader.ts](../../core/src/policy/config-loader.ts) | 138 | zod schemas, `parse*`, `loadPolicyConfiguration`, `PolicyConfigError` |
| [policy_validator.ts](../../core/src/policy/policy_validator.ts) | 118 | `validatePolicyLimits`, `validateAcrossWalletLimits` (cap relationships) |
| [tagged-call.ts](../../core/src/policy/tagged-call.ts) | 80 | `analyzeTaggedCall`: recipients, ERC-20 spending and approvals decoded from model-tagged calldata; `skipped` list of unevaluated checks |
| [README.md](../../core/src/policy/README.md) | 263 | Prose documentation (context only; mismatches in §9) |
| [core/scripts/policy.ts](../../core/scripts/policy.ts) | 128 | `npm run policy`: list/set DB policies |
| [core/scripts/test-blocked-contacts.ts](../../core/scripts/test-blocked-contacts.ts) | 148 | `npm run test:blocked-manual`: DB blocked contacts → `evaluatePrePolicy` |
| [core/config/user-configurables.example.json](../../core/config/user-configurables.example.json) | 20 | Example wallet policy |
| [core/config/phone-book.example.json](../../core/config/phone-book.example.json) | 9 | Example blocked list |
| [test/unit/policy/pre-policy.test.ts](../../core/test/unit/policy/pre-policy.test.ts) | 94 | 6 tests |
| [test/unit/policy/post-policy.test.ts](../../core/test/unit/policy/post-policy.test.ts) | 115 | 5 tests |
| [test/unit/policy/batch-limits.test.ts](../../core/test/unit/policy/batch-limits.test.ts) | 75 | 5 tests |
| [test/unit/policy/across-wallet-limits.test.ts](../../core/test/unit/policy/across-wallet-limits.test.ts) | 77 | 3 tests |
| [test/unit/policy/config-loader.test.ts](../../core/test/unit/policy/config-loader.test.ts) | 43 | 3 tests |
| [test/unit/policy/policy-validator.test.ts](../../core/test/unit/policy/policy-validator.test.ts) | 129 | 9 tests |
| [test/unit/policy/transaction-history.fixture.ts](../../core/test/unit/policy/transaction-history.fixture.ts) | 36 | In-memory SQLite `TransactionHistoryReader` (tests only) |
| [test/unit/policy/TEST_RESULTS.md](../../core/test/unit/policy/TEST_RESULTS.md) | 71 | Manually written test report ("Last verified: 17 November 2026") |

## 2. Architecture

```
  config files / DB rows ──► config-loader (zod + uniqueness) ──► UserConfigurables, AcrossWalletLimits, PhoneBook
                                                          │
  HTTP PUT /policy ─► policy.service ─► PolicyUpdateSchema ┼─► parseUserConfigurables ─► validatePolicyLimits ─► user_policy_configs
                                                          │
  Orchestrator ─► policy-engine.adapter ─┬─ evaluateBatchLimits(request[all steps], user, history?, nowNs, acrossWallets)
     (PolicyRequest built from intent)   │      prompt cap ─► daily (sumSince) ─► monthly (sumSince)   per chain+asset total
                                         │      ─► across-wallet daily (sumAcrossWalletsSince) ─► across-wallet monthly
                                         ├─ evaluatePrePolicy(request[step N], user, phoneBook)
                                         │      size/ids ─► op ─► chain ─► account type ─► account addr
                                         │      ─► recipient valid ─► blocked ─► per-tx limit         (first failure wins)
                                         └─ evaluatePostPolicy(request[1..N], report, user)
                                                gas.maximum parse ─► maximumGasCosts[chain]
                         every check ─► finding(severity, CODE, msg, taskId?) ─► checkResult ─► {success, reason, policyId}
```

## 3. Public surface & dependencies

### (a) Exports used by other modules

| Export | Used by |
|---|---|
| `evaluatePrePolicy`, `evaluatePostPolicy`, `evaluateBatchLimits`, types `PolicyCheckResult`, `PolicyRequest`, `PolicyTask`, `SimulationReport`, `UserConfigurables`, `AcrossWalletLimits`, `PhoneBook` | [orchestrator/adapters/policy-engine.adapter.ts](../../core/src/orchestrator/adapters/policy-engine.adapter.ts). `evaluatePrePolicy` is also used by `scripts/test-blocked-contacts.ts` |
| `loadPolicyConfiguration` | [mcp/host_runtime.ts](../../core/src/mcp/host_runtime.ts), [scripts/orchestrate.ts](../../core/scripts/orchestrate.ts) |
| `parseUserConfigurables` | [repositories/user-policy.repository.ts](../../core/src/repositories/user-policy.repository.ts) (validates stored rows), `http/services/policy.service.ts` |
| `parseAcrossWalletLimits` | [repositories/across-wallet-policy.repository.ts](../../core/src/repositories/across-wallet-policy.repository.ts), `policy.service.ts` |
| `PolicyUpdateSchema`, `AcrossWalletLimitsUpdateSchema` | `http/routes/policy.routes.ts` (`validateBody`), `http/services/policy.service.ts` |
| `PolicyConfigError` | `policy.service.ts` (mapped to policyId 19) |
| `validatePolicyLimits`, `validateAcrossWalletLimits` | `http/services/policy.service.ts` |
| `parsePhoneBook`, `checkDaily/MonthlyTransactionsAcrossWallets`, utils, `recordCommittedSpending`, `InMemoryPolicyUsageRepository` | tests / not used in production code |

### (b) Imports from other modules

- `repositories/policy-usage.repository.ts`: the `TransactionHistoryReader` and `PolicyUsageRepository` types. `index.ts` re-exports the whole module,
  including `InMemoryPolicyUsageRepository` and `SpendingKey`.
- `zod`, `node:fs` (config-loader).
- No simulator imports. The engine keeps its own copy of `SimulationReport`.

## 4. Per-file reference

### 4.1 policy.types.ts

| Type/const | Fields |
|---|---|
| `ACCOUNT_TYPES` | `['eoa','simple','kernel']`. `AccountType` |
| `OPERATION_KINDS` | `['native_transfer','erc20_transfer']`. `OperationKind` |
| `PolicyOutcome` | `'ALLOW'\|'USER_APPROVAL'\|'DENY'` |
| `PolicyReason` | `policyId`, `code`, `message`, `severity: 'USER_APPROVAL'\|'DENY'`, `taskId?` |
| `PolicyCheckResult` | `success: boolean`, `reason: string` (`'success'` on pass), `policyId: number\|null` (null on pass) |
| `PolicyAccount` | `type: AccountType`, `address` |
| `PolicyAsset` | `kind: 'native'\|'erc20'`, `token?` |
| `AutopayRequest` | `requested: true`, `permissionId` |
| `PolicyTask` | `taskId`, `kind`, `chainId`, `account`, `recipient`, `asset`, `amount` (atomic units, decimal string), `autopay?` |
| `PolicyRequest` | `requestId`, `userId`, `walletId`, `tasks` |
| `AssetLimit` | `chainId`, `asset` (`'native'` or token address), `amount` |
| `GasLimit` | `chainId`, `amount` |
| `UserConfigurables` | `version:'1'`, `supportedOperations`, `allowedChains`, `maximumTransactionAmounts`, `maximumPromptAmounts?`, `maximumGasCosts`, `dailySpendingLimits`, `monthlySpendingLimits?`, `autopay {enabled, maximumTransactionAmount}` |
| `AcrossWalletLimits` | `version:'1'`, `dailyTransLimitAcrossWallets`, `monthlyTransLimitAcrossWallets` |
| `BlockedAddress` / `PhoneBook` | `{address, reason}` / `{version:'1', blocked}` |
| `SimulationStep`, `SimulationReport`, `BalanceChange`, `TokenBalanceChange` | Engine-local copy of the simulator report. `accountState.entryPointDeposit?` may be null. There is no `intentHash` field |

### 4.2 policy.utils.ts

`POLICY_IDS` (code → stable id) is listed in §5. Regexes: `ADDRESS_RE = ^0x[0-9a-fA-F]{40}$`, `UINT_RE = ^(0|[1-9][0-9]*)$`.

| Function | Signature / behaviour | Throws |
|---|---|---|
| `policyIdForCode(code)` | `POLICY_IDS[code] ?? 0` | — |
| `isAddress(v)` | regex test (any case, no checksum validation) | — |
| `normalizeAddress(v)` | `toLowerCase()` | — |
| `parseUint(v, field)` | `BigInt(v)` if canonical unsigned decimal | `Error('<field> must be an unsigned decimal integer')` |
| `assetKey(asset)` | `'native'` or lowercased token | `Error` if an ERC-20 token is missing or invalid |
| `findAssetLimit(limits, chainId, asset)` | first limit with the same chain and asset key (case-insensitive). Only used by the disabled scaffold | via `assetKey` |
| `finding(severity, code, message, taskId?)` | builds a `PolicyReason` with `policyId = policyIdForCode(code)` | — |
| `checkResult(reasons)` | empty → `{true,'success',null}`. Otherwise DENY findings sort first, `policyId` = the first one's, `reason` = `"[taskId] CODE: message"` entries joined by `'; '` | — |

### 4.3 pre-policy.ts

**`evaluatePrePolicy(request, user, phoneBook): PolicyCheckResult`** stops at the first failure (each failure goes through `fail(reason)` = `checkResult([reason])`).

| # | Rule | Code (severity, id) |
|---|---|---|
| 1 | `tasks.length === 0` | `EMPTY_BATCH` (DENY, 4), no taskId |
| 2 | *(removed: no task-count cap since the unbounded-batch change; `BATCH_TOO_LARGE` id 5 is retained in `POLICY_IDS` but never raised)* | — |
| — | for each task, in order: | |
| 3 | duplicate `taskId` | `DUPLICATE_TASK_ID` (DENY, 6) |
| 4 | (`supportedOperations` non-empty and `kind` not in it) **or** (`kind === 'contract_call'` and `'contract_call'` not explicitly listed) | `UNSUPPORTED_OPERATION` (DENY, 7). An empty list allows native/ERC-20 transfers but **always denies `contract_call`** (swaps, approvals, any contract interaction) until `contract_call` is listed (`pre-policy.ts:33-38`) |
| 5 | `allowedChains` non-empty and `chainId` not in it (empty list = every chain) | `UNSUPPORTED_CHAIN` (DENY, 8). The message includes the chain |
| 6 | account type ∉ hard-coded `['eoa','simple','kernel']` | `UNSUPPORTED_ACCOUNT_TYPE` (DENY, 9) |
| 7 | `!isAddress(account.address)` | `INVALID_ACCOUNT_ADDRESS` (DENY, 10) |
| 8 | `!isAddress(recipient)` | `INVALID_RECIPIENT` (DENY, 11) |
| 9 | recipient (lowercased) equals a lowercased `phoneBook.blocked[].address` | `RECIPIENT_BLOCKED` (DENY, 12). Message `"The recipient is blocked: <phone-book reason>"` (private) |
| 10 | for the task, each `additionalSpending` entry and each `approvals` entry (model-tagged, decoded from calldata): a matching per-tx limit exists (`chainId` and asset) and `amount > limit` | `TRANSACTION_LIMIT_EXCEEDED` (USER_APPROVAL, 13). Equality passes. No limit means no cap |
| — | autopay (`AUTOPAY_DISABLED` 21, `EOA_AUTOPAY_UNSUPPORTED` 22, `AUTOPAY_LIMIT_EXCEEDED` 23) | **commented out** (inactive) |

`parseUint` on the task amount or the limit amount can throw (no try/catch). Internal helpers:
- `findTransactionLimit(task, user)`: returns undefined if an ERC-20 task has no token.
- `checkRecipient(taskId, recipient, phoneBook)`.
- The `checkAutopay` function is commented out.
- Does not mutate its input (tested).

### 4.4 post-policy.ts

`PostPolicyOptions {usage?: PolicyUsageRepository, now?: Date}`. Accepted but unused, because the daily check is disabled.

**`evaluatePostPolicy(request, simulation, user, options = {})`** runs only `checkGas`. The `request` and `options` parameters are not used on the active path.

**`checkGas(simulation, user)`** (internal):
- Parses `simulation.gas.maximum` before looking up a limit, so an invalid value fails even when no limit is configured.
- Finds the `maximumGasCosts` entry for `simulation.chain.chainId`. `maximum > limit` gives `GAS_LIMIT_EXCEEDED` (USER_APPROVAL, 14). Equality passes.
- Any parse failure (report or configured limit) gives `INVALID_GAS_REPORT` (DENY, 14).
- Does not check outcome, chain, account, request id, step order or count (tested).

**`checkDailySpending(...)`** (internal, never called; labelled "V2 scaffold"):
- Sums tasks per chain and asset, then compares `usage.getCommitted({…, date: UTC YYYY-MM-DD}) + amount` with `dailySpendingLimits`.
- Codes: `DAILY_USAGE_UNAVAILABLE`, `DAILY_SPENDING_LIMIT_EXCEEDED`, `INVALID_DAILY_SPENDING_DATA`.

**`recordCommittedSpending(request, usage, now)`** (exported, unused): calls `usage.addCommitted(...)` per task.

### 4.5 batch-limits.ts

Constants: `DAY_NS = 86_400_000_000_000n`, `MONTH_NS = 30 × DAY_NS`.

**`promptTotals(request)`** (internal): a map keyed by `JSON[chainId, assetKey]` to the summed `parseUint(amount)`. It can throw.

**`evaluateBatchLimits(request, user, history?, nowNs = Date.now()*1e6, acrossWallets?)`**: per (chain, asset) total, in insertion order. Matching uses `chainId` and `limit.asset.toLowerCase() === assetKey`.

| # | Rule | Code (severity, id) |
|---|---|---|
| 1 | `maximumPromptAmounts` match and total > limit | `PROMPT_AMOUNT_LIMIT_EXCEEDED` (USER_APPROVAL, 1) |
| 2 | `dailySpendingLimits` match: no `history` | `DAILY_USAGE_UNAVAILABLE` (DENY, 2) |
| 2b | `history.sumSince({userId, walletId, chainId, asset, fromNs: now−DAY, toNs: now}) + total > limit` | `DAILY_SPENDING_LIMIT_EXCEEDED` (USER_APPROVAL, 2) |
| 3 | `monthlySpendingLimits` match: no `history` | `MONTHLY_USAGE_UNAVAILABLE` (DENY, 3) |
| 3b | same with a 30-day window | `MONTHLY_SPENDING_LIMIT_EXCEEDED` (USER_APPROVAL, 3) |
| 4 | `checkDailyTransactionsAcrossWallets` | see below (24) |
| 5 | `checkMonthlyTransactionsAcrossWallets` | see below (25) |
| — | any throw (bad amount or token, negative history sum) | `BATCH_LIMIT_UNAVAILABLE` (DENY, 18) |

The windows include both ends (`fromNs..toNs` inclusive in the reader). All rules for one asset group run before the next group.
The across-wallet checks run after all groups.

**`checkAcrossWalletWindow(request, limits, history, nowNs, windowNs, unavailableCode, exceededCode, label)`** (internal):
- Empty limits pass.
- For each total with a matching limit: no history gives `unavailableCode` (DENY).
- Otherwise `history.sumAcrossWalletsSince({userId, chainId, asset, fromNs, toNs})`. A negative sum throws.
- `spent + total > limit` gives `exceededCode` (USER_APPROVAL).
- It has its own try/catch: any throw gives `unavailableCode` (DENY, message "could not be evaluated safely").

| Exported wrapper | Limits used | Codes |
|---|---|---|
| `checkDailyTransactionsAcrossWallets(request, limits, history?, nowNs?)` | `dailyTransLimitAcrossWallets`, 24 h | `DAILY_ACROSS_WALLETS_USAGE_UNAVAILABLE` / `DAILY_ACROSS_WALLETS_LIMIT_EXCEEDED` (24) |
| `checkMonthlyTransactionsAcrossWallets(...)` | `monthlyTransLimitAcrossWallets`, 30 d | `MONTHLY_ACROSS_WALLETS_USAGE_UNAVAILABLE` / `MONTHLY_ACROSS_WALLETS_LIMIT_EXCEEDED` (25) |

A `null`/`undefined` limits object means no caps.

### 4.6 config-loader.ts

zod building blocks:
- `Address = /^0x[0-9a-fA-F]{40}$/`
- `Uint = /^(0|[1-9][0-9]*)$/`
- `ChainId` = positive int ≤ MAX_SAFE_INTEGER
- `AssetLimitSchema {chainId, asset: 'native'|Address, amount: Uint}.strict()`

| Schema | Definition |
|---|---|
| `UserConfigurablesSchema` (strict) | `version:'1'`, `supportedOperations` enum[] min 1, `allowedChains` ChainId[] min 1, `maximumTransactionAmounts` AssetLimit[], `maximumPromptAmounts` AssetLimit[] **default []**, `maximumGasCosts {chainId, amount}.strict()[]`, `dailySpendingLimits` AssetLimit[], `monthlySpendingLimits` **default []**, `autopay {enabled, maximumTransactionAmount: Uint}.strict()` |
| `PolicyUpdateSchema` | `UserConfigurablesSchema.omit({version, autopay}).partial()`, then `maximumPromptAmounts` and `monthlySpendingLimits` re-declared as optional without the default (so an omitted PUT field stays omitted) |
| `AcrossWalletLimitsSchema` (strict) | `version:'1'`, `dailyTransLimitAcrossWallets`, `monthlyTransLimitAcrossWallets` (both AssetLimit[]) |
| `AcrossWalletLimitsUpdateSchema` | omit `version`, partial |
| `PhoneBookSchema` (strict, not exported) | `version:'1'`, `blocked: {address: Address, reason: trimmed string 1..300}.strict()[]` |

| Function / class | Behaviour | Throws |
|---|---|---|
| `class PolicyConfigError(file, issues, options?)` | `name='PolicyConfigError'`, message `"Invalid policy configuration in <file>:\n  - …"`, has `file`, `issues` | — |
| `readJson(file)` (internal) | `fs.readFileSync` + `JSON.parse` | `PolicyConfigError(file, ['file must exist and contain valid JSON'])` |
| `issues(zodError)` (internal) | `"path: message"` strings (`(root)` for an empty path) | — |
| `ensureUnique(file, values, label)` (internal) | case-insensitive duplicate detection | `PolicyConfigError([duplicate <label>: v])` |
| `parseUserConfigurables(value, file='<memory>')` | schema, then uniqueness of chains, tx limits (`chain:asset`), gas limits (chain), prompt, daily and monthly limits | `PolicyConfigError` |
| `parseAcrossWalletLimits(value, file)` | schema, then uniqueness of daily and monthly entries | `PolicyConfigError` |
| `parsePhoneBook(value, file)` | schema, then uniqueness of blocked addresses | `PolicyConfigError` |
| `loadPolicyConfiguration({userConfigurables, phoneBook})` | reads and parses both files and returns `{user, phoneBook}`. Synchronous file IO | `PolicyConfigError` |

It also re-exports `ACCOUNT_TYPES`. The loader does **not** call `policy_validator`.

### 4.7 policy_validator.ts

Internal helpers:
- `parseAmount` (throws on non-uint).
- `deny(code, msg)`, which returns `{false, "CODE: msg", policyIdForCode}`.
- `key(limit) = "chainId:asset.lower"`.
- `matching(limits, limit)`.

**`validatePolicyLimits(user)`** returns the first violation:
1. A tx limit greater than the matching prompt limit gives `TRANSACTION_LIMIT_EXCEEDS_PROMPT_LIMIT` (15).
2. A prompt limit greater than the matching daily limit gives `PROMPT_LIMIT_EXCEEDS_DAILY_LIMIT` (16).
3. A tx limit **without a matching prompt limit** that is greater than the matching daily limit gives `TRANSACTION_LIMIT_EXCEEDS_DAILY_LIMIT` (17).
4. A monthly limit smaller than the matching daily limit gives `MONTHLY_LIMIT_BELOW_DAILY_LIMIT` (26).
5. A parse error gives `INVALID_POLICY_LIMIT` (19).

Equal caps pass. Missing caps are not treated as zero.

**`validateAcrossWalletLimits(limits)`**: a monthly across-wallet limit smaller than the matching daily one gives `MONTHLY_ACROSS_WALLETS_LIMIT_BELOW_DAILY_LIMIT` (27). A parse error gives `INVALID_POLICY_LIMIT` (19).

Neither function checks the relationship between per-wallet and across-wallet caps, or gas limits.

### 4.8 index.ts

`export *` from config-loader, policy.types, policy.utils, post-policy, pre-policy, batch-limits and `../repositories/policy-usage.repository.js`.
`policy_validator.ts` is **not** re-exported. Consumers import it directly.

### 4.9 scripts/policy.ts (`npm run policy`)

Options: `--username`, `--wallet`, `--set`, `--eth` (default `'1'`), `--gas` (default `'0.01'`), `--chain`.
- `main()`: `loadConfig()`, a logger at error level, `initDatabase()`. Queries `users` (optionally by username).
  - No accounts: prints a message and exits 0, or exits 2 if `--username` was given.
- `--set`:
  - Takes `users[0]` and its wallets from `user_wallets`. A missing or unknown `--wallet` exits 2.
  - Calls `createPolicyService(userPolicyStore, acrossWalletPolicyStore).update(userId, wallet, {both ops, allowedChains:[chain], per-tx = parseEther(eth), prompt [], gas = parseEther(gas), daily [], monthly []})`.
  - `chain` = `--chain`, else `config.simulator.chainId`, else 31337.
  - A refusal prints `Refused (<policyId>): <reason>` and exits 1.
- Listing: for each user and wallet, reads `user_policy_configs` rows.
  - No row prints `no policy → every transaction is refused (POLICY_NOT_CONFIGURED)`.
  - Otherwise prints the fields without `version`/`autopay`, with native amounts shown in ETH via `readable()`. Gas rows (no `asset`) get the suffix `(gas)`.
  - The `wallet_address='*'` row is printed as "across all wallets".
- A top-level catch prints `Not saved: <zod issues | message>` and exits 1.
- `closeDatabase()` in `finally`. The DB is encrypted (SQLCipher).

### 4.10 scripts/test-blocked-contacts.ts (`npm run test:blocked-manual`)

A manual script that writes to the real app DB (via `phonebook/database.js`):
1. Calls `unblockContact` for cleanup.
2. Calls `listBlockedContacts`. It prints "success" whatever the list contains.
3. `blockContact(TEST_USER, TEST_WALLET, {blockedAddress: 0x3333…, name})`, then `isContactBlocked`.
4. Builds a `PhoneBook` from the DB entries (`reason = name || 'blocked by user'`) and calls `evaluatePrePolicy`. It expects `policyId 12`, otherwise it returns 1.
5. `unblockContact`, then re-evaluates (the reason uses `name ?? ''`) and expects success.

Sets `process.exitCode` and calls `closeDatabase()` in `finally`. This shows how a DB phone book could feed the engine. No production code path does this (see §9).

## 5. Protocols & data formats

**Result**: `{ "success": true, "reason": "success", "policyId": null }` or
`{ "success": false, "reason": "[step-2] RECIPIENT_BLOCKED: The recipient is blocked: <note>", "policyId": 12 }`.
The `[taskId] ` prefix appears only when the finding has a taskId (pre-policy task findings). Batch and post findings have none.

### Decision codes

The orchestrator-facing code is the lowercased engine code, extracted by `policyReasonCode` in the adapter. The fixed message comes from `POLICY_MESSAGES` in the adapter.

| Code | Id | Severity | Stage | Fixed message (adapter) |
|---|---|---|---|---|
| `PROMPT_AMOUNT_LIMIT_EXCEEDED` | 1 | USER_APPROVAL | pre-batch | Total amount in this prompt exceeds your configured limit. |
| `DAILY_USAGE_UNAVAILABLE` / `DAILY_SPENDING_LIMIT_EXCEEDED` | 2 | DENY / USER_APPROVAL | pre-batch | Transaction history is unavailable. / Transactions in the past 24 hours plus this prompt exceed your configured limit. |
| `MONTHLY_USAGE_UNAVAILABLE` / `MONTHLY_SPENDING_LIMIT_EXCEEDED` | 3 | DENY / USER_APPROVAL | pre-batch | … / …past 30 days… |
| `EMPTY_BATCH` | 4 | DENY | pre | At least one task is required. |
| `BATCH_TOO_LARGE` | 5 | DENY | pre | A request may contain at most 10 tasks. |
| `DUPLICATE_TASK_ID` | 6 | DENY | pre | Every task must have a unique task ID. |
| `UNSUPPORTED_OPERATION` | 7 | DENY | pre | This operation is not enabled. |
| `UNSUPPORTED_CHAIN` | 8 | DENY | pre | This chain is not enabled. |
| `UNSUPPORTED_ACCOUNT_TYPE` | 9 | DENY | pre | The account type is not supported. |
| `INVALID_ACCOUNT_ADDRESS` | 10 | DENY | pre | The selected account must be a valid address. |
| `INVALID_RECIPIENT` | 11 | DENY | pre | The recipient must be a valid address. |
| `RECIPIENT_BLOCKED` | 12 | DENY | pre | The recipient is blocked by your policy settings. |
| `TRANSACTION_LIMIT_EXCEEDED` | 13 | USER_APPROVAL | pre | The transaction amount exceeds your configured per-transaction limit. |
| `GAS_LIMIT_EXCEEDED` / `INVALID_GAS_REPORT` | 14 | USER_APPROVAL / DENY | post | The simulated maximum gas cost exceeds your configured limit. / The simulation contains an invalid gas value. |
| `TRANSACTION_LIMIT_EXCEEDS_PROMPT_LIMIT` | 15 | — | validator | (not in adapter table) |
| `PROMPT_LIMIT_EXCEEDS_DAILY_LIMIT` | 16 | — | validator | — |
| `TRANSACTION_LIMIT_EXCEEDS_DAILY_LIMIT` | 17 | — | validator | — |
| `BATCH_LIMIT_UNAVAILABLE` | 18 | DENY | pre-batch | Batch limits could not be evaluated safely. |
| `INVALID_POLICY_LIMIT` | 19 | — | validator; also used by policy.service for config/initial-field errors | — |
| `INVALID_DAILY_SPENDING_DATA` | 20 | DENY | disabled scaffold | Daily spending could not be evaluated safely. |
| `AUTOPAY_DISABLED` / `EOA_AUTOPAY_UNSUPPORTED` / `AUTOPAY_LIMIT_EXCEEDED` | 21/22/23 | — | commented out | present in the adapter table |
| `DAILY_ACROSS_WALLETS_USAGE_UNAVAILABLE` / `…_LIMIT_EXCEEDED` | 24 | DENY / USER_APPROVAL | pre-batch | Transaction history across your wallets is unavailable. / Transactions across your wallets in the past 24 hours plus this prompt exceed your configured limit. |
| `MONTHLY_ACROSS_WALLETS_USAGE_UNAVAILABLE` / `…_LIMIT_EXCEEDED` | 25 | DENY / USER_APPROVAL | pre-batch | … / …past 30 days… |
| `MONTHLY_LIMIT_BELOW_DAILY_LIMIT` | 26 | — | validator | — |
| `MONTHLY_ACROSS_WALLETS_LIMIT_BELOW_DAILY_LIMIT` | 27 | — | validator | — |
| `POLICY_NOT_CONFIGURED` (adapter-made) | 0 | — | adapter | Set up your policy before making a transaction. |
| any unparseable reason → `policy_denied` | — | — | adapter | A policy check prevented this request. |

Severity is never surfaced. `PolicyCheckResult` has no severity field, and the adapter turns every failure into a deny.

**Config files** (gitignored copies `core/config/user-configurables.json` and `core/config/phone-book.json`, made from the `*.example.json` files):

```json
{ "version": "1", "supportedOperations": ["native_transfer", "erc20_transfer"], "allowedChains": [11155111],
  "maximumTransactionAmounts": [{ "chainId": 11155111, "asset": "native", "amount": "100000000000000000" }],
  "maximumPromptAmounts":      [{ "chainId": 11155111, "asset": "native", "amount": "200000000000000000" }],
  "maximumGasCosts":           [{ "chainId": 11155111, "amount": "20000000000000000" }],
  "dailySpendingLimits": [], "monthlySpendingLimits": [],
  "autopay": { "enabled": false, "maximumTransactionAmount": "0" } }
{ "version": "1", "blocked": [{ "address": "0x3333333333333333333333333333333333333333", "reason": "Example blocked recipient" }] }
```

Amounts are unsigned decimal strings in atomic units (wei or token base units). An empty array means no cap of that kind.

**DB tables** (through repositories, not the engine):
- `user_policy_configs(user_id, wallet_address, policy_json, updated_at)`. A real wallet row holds `UserConfigurables`. `wallet_address='*'` holds `AcrossWalletLimits`.
  Rows are re-validated on read with `parse*`.
- `phonebook_blocked` (migration 23) is read only by `test-blocked-contacts.ts` and the phonebook HTTP service, not by the engine adapter.
- `TransactionHistoryReader` has no production implementation. The test fixture's `transaction_history` table is in-memory only.

**Env**: none read by `core/src/policy`. Callers choose the file paths (`MCP_POLICY_FILE`, `MCP_PHONE_BOOK_FILE`, CLI flags).

## 6. Interactions with other modules

1. **Orchestrator run** (via the adapter):
   1. Pre-batch: `evaluateBatchLimits` on all resolved steps, once.
   2. For each step N:
      1. `evaluatePrePolicy` on the one-task request for step N.
      2. Simulation.
      3. `evaluatePostPolicy` on tasks 1..N with the report for 1..N.

   A denial maps to `pre_policy_denied` (stepIndex null for pre-batch) or `post_policy_denied`, with code, message and policyId. See [orchestrator.md](orchestrator.md).
2. **MCP host** ([host_runtime.ts:449-463](../../core/src/mcp/host_runtime.ts)): `createPolicyEngineAdapter({getUserPolicy: userPolicyStore.get, getAcrossWalletLimits: acrossWalletPolicyStore.get, getPhoneBook: listBlockedContacts(userId, walletAddress), history: transactionSpendingRepository, ...})`. Policy is therefore DB-backed per user and wallet, evaluated in the **MCP child process**, outside the model. The file-based loader remains for scripts only. (The earlier note that production passes only file config is obsolete.)
3. **HTTP policy API** (`http/services/policy.service.ts`, documented elsewhere):
   1. `PolicyUpdateSchema.parse`.
   2. Merge with the stored policy. The first save needs every initial field, else policyId 19.
   3. `parseUserConfigurables` with autopay forced off. A `PolicyConfigError` maps to 19.
   4. `validatePolicyLimits`, then `userPolicyStore.update` inside a transaction.

   The across-wallet path uses `AcrossWalletLimitsUpdateSchema`, then `parseAcrossWalletLimits`, then `validateAcrossWalletLimits`.
4. **Repositories**: `userPolicyStore.get` and `acrossWalletPolicyStore.get` parse stored JSON through the config-loader. `policy-usage.repository` defines the reader interfaces the engine consumes.

## 7. Error model

- Evaluators return `PolicyCheckResult` and do not throw for policy violations.
- `evaluateBatchLimits` catches all internal errors (`BATCH_LIMIT_UNAVAILABLE`). The across-wallet checks catch their own (`*_USAGE_UNAVAILABLE`).
- `checkGas` catches parse errors (`INVALID_GAS_REPORT`).
- `evaluatePrePolicy` does **not** catch. A non-canonical `amount` or limit makes `parseUint` throw. Through the adapter this becomes an orchestrator `internal_error`.
- Missing history for a configured rolling limit fails closed (DENY).
- The config loaders throw `PolicyConfigError` (with `file` and `issues`) for unreadable JSON, schema violations or duplicates.
- The validators return `PolicyCheckResult` (with code 19 on a parse failure).

## 8. Tests

| File | Verifies |
|---|---|
| `pre-policy.test.ts` (6) | An exact-limit amount passes and the input is not mutated. Any unblocked valid recipient passes. A blocked recipient wins over the amount (`[t1] RECIPIENT_BLOCKED`, id 12). Over-limit gives id 13. `simple`/`kernel` accounts pass and an autopay flag is ignored. One blocked task (`[t2]`) denies the whole request |
| `post-policy.test.ts` (5) | Success. Outcome and checks are not revalidated. Gas above the limit gives `GAS_LIMIT_EXCEEDED` (14). Daily limits are ignored. Request id, chain, account, step index and kind are not revalidated |
| `batch-limits.test.ts` (5) | Counts only this user/wallet/chain within the 24 h window (boundary inclusive). Prompt limit (id 1). Daily exceeded. Daily without history gives `DAILY_USAGE_UNAVAILABLE` (2). Monthly 30 d window (boundary included, future/other excluded). Monthly without history fails closed. An empty table counts as zero |
| `across-wallet-limits.test.ts` (3) | The daily total sums all of the user's wallets plus the prompt once (id 24), and a limit of 12 passes. Monthly 30 d (id 25). Configured limits without history fail closed. Empty or non-matching limits pass |
| `config-loader.test.ts` (3) | A valid config loads with `monthlySpendingLimits` defaulting to `[]`. A negative gas amount is rejected. Monthly amounts and duplicates. Duplicate blocked addresses are rejected |
| `policy-validator.test.ts` (9) | Codes 15/16/17. Equal caps pass and comparisons are scoped by chain and asset. Token case-insensitivity, and missing caps are not invented. Monthly < daily (26) and across-wallet (27), both case-insensitive |
| `transaction-history.fixture.ts` | In-memory `better-sqlite3-multiple-ciphers` table `transaction_history(id, user_id, wallet_address, chain_id, asset, amount, timestamp_ns)`. Timestamps are stored as 20-digit zero-padded text so text comparison orders them correctly. Implements `sumSince` (per wallet) and `sumAcrossWalletsSince` (summed per wallet, then totalled). Wallet and asset are lowercased |
| `TEST_RESULTS.md` | A prose checklist of the covered cases and commands. "Latest output" claims PASS for the validator tests, 6/6 flow cases and the suite, and FAIL for the type-check (an unrelated `reference-resolver.ts` import) |

## 9. Notes & observations

- **Wired in production since the DB policy change.** `host_runtime.ts:449-463` supplies DB policies, across-wallet limits, DB blocked contacts and `transactionSpendingRepository` as the history reader, so daily/monthly rolling limits are evaluated (they no longer fail with `*_USAGE_UNAVAILABLE` unless the reader throws).
- **Severity is lost.** `USER_APPROVAL` exists in `PolicyReason`, but the adapter turns every failure into a hard deny (`policy-engine.adapter.ts` doc comment, `decide`). There is no approve-anyway path.
- **Dead or inactive code.** Autopay checks in `pre-policy.ts` are commented out; `checkDailySpending`, `recordCommittedSpending`, `InMemoryPolicyUsageRepository` and `PostPolicyOptions` are unused; `policy.service.ts` forces `autopay: {enabled:false, maximumTransactionAmount:'0'}` on every save.
- **Unreachable rules.** Through the adapter pre-policy is a one-task batch, so `EMPTY_BATCH` and `DUPLICATE_TASK_ID` cannot occur; `BATCH_TOO_LARGE` no longer exists.
- **Validator coverage.** `validatePolicyLimits` is not run by the file loader, so file configs can violate the cap hierarchy. It does not compare per-wallet caps with across-wallet daily caps.
- `contracts/policy-decision.schema.json` omits `policyId` and does not match `PolicyCheckResult`.
- **Manual scripts.** `scripts/policy.ts --set` without `--username` applies to the first user by `created_at`.

## 10. What is implemented now

| Capability | Where |
|---|---|
| Per-wallet policy (`user_policy_configs`, keyed `(user_id, lower(wallet_address))`) with `supportedOperations`, `allowedChains`, `customChains`, `maximumTransactionAmounts`, `maximumPromptAmounts`, `maximumGasCosts`, `dailySpendingLimits`, `monthlySpendingLimits` | `config-loader.ts`, `user-policy.repository.ts` |
| User-wide across-wallet daily/monthly limits (stored under the `'*'` row and `across-wallet-policy.repository.ts`) | `batch-limits.ts`, `policy.service.ts` |
| Blocked recipients from the phonebook, per wallet; contract-call recipients/spenders tagged by the builder are checked as recipients too | `pre-policy.ts:67-80`, `tagged-call.ts` |
| Model-tagged ERC-20 spending and approval ceilings checked against per-transaction limits; prompt/daily/monthly totals include them (not approvals) | `tagged-call.ts`, `batch-limits.ts:8-18` |
| Cumulative gas check on the final candidate | `post-policy.ts` |
| Rolling windows: 24 h and 30 d, confirmed transactions only, computed from `trxn_status` | `transaction-spending.repository.ts` |
| Parent-request (planner workflow) prompt and gas budgets at ticket publication | `transactions/workflow-limits.ts` |
| Policy fingerprint (sha256 of the user's policies and blocked list) checked again at publication | `transactions/reviewed-execution.ts:24-28,83` |
| Policy writes need the account password re-entered (see below) | `http/routes/policy.routes.ts`, [auth-and-sessions.md](auth-and-sessions.md) |

### Policy unlock

`PUT /policy` and `PUT /policy/across-wallets` run `authenticate(['user'])` then `requirePolicyUnlock`, which fails `POLICY_PASSWORD_REQUIRED` unless the auth session has an unexpired unlock. `POST /policy/unlock {password}` re-checks the scrypt password with the same lockout counters as login and stores a fixed expiry `min(session.expiresAt, now + 5 min)` in an in-memory map (`auth.ts:145,285-298`). Saves do not extend it. Agent tokens cannot call these routes. `GET` routes need only a user session. The unlock map is process-local and lost on restart.

## 11. Trust boundary: what is enforced outside the model

- Policy runs in the host (MCP child) from DB rows keyed by the trusted `HostContext.userId` and the **resolved intent's account address**; the model supplies neither. Raw policy reasons (which can contain private contact notes) stay host-side; the model sees only a lowercase code and a fixed message (`policy-engine.adapter.ts:176-224`).
- Policy cannot be changed by the model or an agent token (`['user']` + password unlock). The unlock window is the main exposure: any XSS/token theft within 5 minutes of an unlock can raise limits.
- Fail-closed cases: unreadable/invalid amounts in batch limits (`BATCH_LIMIT_UNAVAILABLE`), missing history reader when a rolling limit is configured, invalid gas report, blocked recipients, unsupported chain/operation when configured. A thrown error in `evaluatePrePolicy` becomes an orchestrator `internal_error` (also a stop).
- **Fail-open cases (see issues 1-3).**
- Builder-supplied annotations are trusted for roles (`recipient_address`, `amount_transferred`) but values are read from validated calldata (`tagged-call.ts`); unannotated or ambiguous calls are *not evaluated*, only logged.

## 12. Config / env

No policy-specific env vars in `config/env.ts`. Policy lives in the app DB. File loader inputs (scripts only): `core/config/user-configurables.json`, `core/config/phone-book.json` (`MCP_POLICY_FILE`, `MCP_PHONE_BOOK_FILE` are no longer read by `host_runtime.ts`). Hard-coded: unlock `POLICY_UNLOCK_MS = 5 min` (`auth.ts:145`), windows 24 h / 30 d (`batch-limits.ts:6-7`), valid account types `eoa|simple|kernel`.

## 13. Known issues / limitations / pending work

1. **No policy row means no limits (fail-open), and the row is per address.** `userFor` falls back to `unrestricted` when `getUserPolicy` returns null (`policy-engine.adapter.ts:79-92`); policies are created only by the first `PUT /policy`, there is no default policy at sign-up. Even the "unrestricted" object has `supportedOperations: []`, which still **denies every `contract_call`** (`pre-policy.ts:33-38`), so swaps/approvals fail until a policy lists `contract_call`, while native and ERC-20 `transfer` steps pass with no cap. `allowedChains: []` allows any chain.
2. **Autopay wallet has no policy or blocklist unless a row exists for its address.** `userFor` and `getPhoneBook` both key on `intent.account.address` (`policy-engine.adapter.ts:84-92`, `:120`; `host_runtime.ts:452-457`). For an Autopay ticket the account is the separate Autopay wallet address, while `policy.controller.ts` reads/writes only `req.auth.session.address` (the connected wallet) and `phonebook.controller.ts:42` scopes blocked contacts by the same address. The UI therefore cannot create a policy or blocklist for the Autopay address, so per-wallet transaction/prompt/daily/monthly/gas limits and blocked recipients do not apply to Autopay unless such rows were created some other way. Across-wallet limits are keyed by `userId` and the across-wallet history sum is user-wide (`transaction-spending.repository.ts` `sumAcrossWalletsSince` with no wallet filter), so they do apply if configured. Autopay's own session budget is separate; see [autopay.md](autopay.md).
3. **Rolling limits count confirmed transactions only** (`transaction-spending.repository.ts:35`). In-flight (`claiming/signing/submitted`) amounts are not counted, so concurrent prompts can overshoot daily/monthly limits; only the parent-workflow check refuses publication while earlier steps are pending.
4. **Unevaluated checks are best effort.** Contract calls without annotations, with ambiguous amounts, unknown assets or unsupported tags skip recipient/spending checks (`tagged-call.ts:23-80`) and are only logged (`policy-engine.adapter.ts:62-76`, `console.error` fallback goes to stderr). A model that omits tags can avoid spending/recipient limits for contract calls; the blocked-recipient check still covers the call's `to`. Legacy history without receipt token evidence is skipped (`transaction-spending.repository.ts:51-60`).
5. **Historical token spending relies on receipt `Transfer` logs of the account only** (`execution/token-spending.ts`), and native spending uses the requested `value`, not internal transfers.
6. **No USER_APPROVAL tier.** Over-limit transactions are hard denials; the "approve anyway" severity is dropped (`policy-engine.adapter.ts:56-57`).
7. **Gas limit and cumulative gas** use reviewed `maxGasCost`; per-wallet gas limits are keyed by chain only.
8. **Policy edits take effect for new reviews only.** Existing tickets are not re-evaluated; publication re-checks only the fingerprint match (`reviewed-execution.ts:83`), so a changed policy forces a re-simulation but a ticket already published remains executable.
9. **`unlock` state is in memory** and lost on restart; no rate limit beyond the scrypt lockout counters (see [auth-and-sessions.md](auth-and-sessions.md)).
10. **`evaluatePrePolicy` can throw** on non-canonical numeric strings (no try/catch), producing an orchestrator `internal_error` instead of a policy code.
