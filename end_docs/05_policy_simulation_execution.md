# 05 — Policy Engine, Transaction Simulator, Orchestrator and Execution Verification

> **Component scope.** The deterministic policy engine (`core/src/policy/`), the orchestrator that sequences policy
> and simulation (`core/src/orchestrator/`), the Anvil-based fork simulator (`core/src/simulator/`), the shared domain
> contracts (`core/src/domain/` — execution intent, simulation report, transaction request, execution ticket), and the
> execution/verification service (`core/src/execution/`). Autopay (on-chain ongoing permission) is covered in report
> 06; its interaction with policy is summarised here.
>
> **Rubric areas served:** User intent & signing permissions (spending limits, ongoing permissions, "what is signed is
> what was authorised"), Attack resistance (checks outside the LLM), Privacy (what the simulator's RPC sees),
> Reproducibility (55/55 integration tests).

---

## 1. Motivation and Challenges

### 1.1 The problem

Even a perfect agent can propose a transaction that is *valid* but *not acceptable*: too large, to a blocked address,
on the wrong chain, with excessive gas, or with side effects nobody expected (a fee-on-transfer token, a contract
that pulls more tokens than shown). And the most dangerous moment is the gap between "the user approved X" and "the
wallet signed Y".

This component answers three questions with **code, not model judgement**:

1. **Is it allowed?** — user-configured limits and permissions (policy engine).
2. **What would actually happen?** — execute it on a private copy of the chain and observe balances (simulator).
3. **Did the chain do exactly what was approved?** — compare the mined transaction with the approved request
   (execution verifier).

### 1.2 Why it is hard

| Challenge | Example |
|---|---|
| Splitting attacks | Ten 0.1 ETH transfers to evade a 1 ETH per-transaction limit |
| Multiple wallets | Daily limit per wallet vs. across all the user's wallets |
| Opaque contract calls | An `approve` hidden in arbitrary calldata |
| Dependent steps | `approve` must precede `swap`; a later step uses tokens produced by an earlier one |
| Fork fidelity | Base fee changes between blocks; receipts get missed; nonces queue forever |
| State drift | The chain changes between simulation and signing |
| The wallet can change things | A user (or a malicious wallet extension) edits the recipient in the popup |
| Partial failure | Step 2 of 3 fails after step 1 has already confirmed on chain |

### 1.3 Existing solutions and gaps

| Existing solution | Covers | Gap for us |
|---|---|---|
| Wallet-native simulation (e.g. MetaMask/Rabby transaction previews) | Shows asset changes for one transaction at signing time | Single tx; no user-defined limits; no binding to an AI's proposal; runs on the vendor's service |
| Hosted simulation APIs (Tenderly, Alchemy simulation) | Rich traces | Calldata and addresses sent to a third party; a dependency the user does not control |
| `eth_call` / `eth_estimateGas` | Cheap pre-checks | No multi-step state (step 2 cannot see step 1's effects) |
| Smart-account session keys (ERC-4337 / ERC-7579 modules) | On-chain limits | Requires a smart account; not available for plain EOAs |
| Allowance/spend-limit dApps | Spend caps | Not integrated with natural-language proposals |

---

## 2. Design Decisions

### 2.1 Policy as a pure deterministic function

The policy engine **never signs, broadcasts, simulates or rewrites a task**. It returns only
`{success: true}` or `{success: false, reason, policyId}` (`core/src/policy/policy.types.ts:18-24`). It never treats
model output as user authorisation (principle of least privilege). Policies are edited **only by the user** through
password-re-verified HTTP routes — **no MCP tool can write policy**, and agent tokens are refused
(`core/src/http/routes/policy.routes.ts:18-26`).

### 2.2 Local fork simulation with Anvil (and what was rejected)

| Option | Pros | Cons | Decision |
|---|---|---|---|
| `eth_call` / `eth_estimateGas` on the provider | Simple | No multi-step state; calldata sent to the provider | Rejected |
| Hosted multi-tx simulation (Tenderly-style) | Rich traces | External dependency; plaintext calldata/addresses to a third party | Rejected |
| **Anvil fork on the user's machine** | Reuses Foundry's snapshot/revert, impersonation, JSON-RPC; executes locally | Separate process + local RPC port; missing state fetched lazily from upstream RPC | **Chosen** |
| In-process EVM (revm / pyrevm) | No separate process or port; direct opcode instrumentation | Must write our own remote-state adapter, encoding, decoding; more effort | Kept as future work |

Latency was **not** the deciding factor: in the team's measurements the LLM contributed ~4.6 s per request versus
< 1 s for the chain operations. The more interesting difference was attack surface (no local RPC port with revm);
but an in-process EVM shares the application's memory, so it is not automatically "tamper-proof" either.

**Architecture evolution of the simulator** (team notes):
1. *Blank local Anvil* with mock ERC-20s (phases P0–P7: health check, snapshot/execute/revert, ERC-20 events, gas and
   JSON review, text review, multi-step plans, Sepolia fork with real USDC).
2. A *long-running simulation daemon* was designed (canonical request/response schemas, retry classification
   `DO_NOT_RETRY / ASK_USER / RETRY`) but **not built**.
3. **Direct, stateless simulator** talking to a **private Anvil fork per request** (`ForkSessionPool`) — current.
4. **Incremental checkpoint recovery** (commit `29700d0`, 4 Dec) — current.

**Real bugs found while building it, and their fixes** (each is now a code-level invariant):

| Bug | Fix |
|---|---|
| Reusing one snapshot across runs leaked state | Fresh snapshot per simulation + verified restoration |
| Base fee drifts block to block → non-reproducible gas | Pin the initial base fee |
| viem `waitForTransactionReceipt` gave up too early on forks | Poll `eth_getTransactionReceipt` directly (50 ms) |
| viem's ~4 s block-number cache broke rollback checks | `cacheTime: 0` on fork clients (`chain-fork.ts:73-77`) |
| Too-high-nonce txs stayed queued after revert | Validate nonces; drop accepted-but-unmined txs |
| Reverted receipts carry no reason | Replay the call read-only at block − 1, map to a fixed vocabulary |
| Duplicate token symbols (two "USDC") | Identify tokens by address |
| ETH self-transfers counted as outgoing | Self-transfers only cost gas |

### 2.3 Why intent-to-effects instead of "did it revert?"

A successful receipt only proves the code ran. The report compares **observed balance changes** (before vs after
state) with the **expected effects** of the queued steps, and raises notices for anything unexplained (§3.6). Balances
are treated as truth; events are only used to discover tokens.

### 2.4 Selective execution instead of all-or-nothing

If one item in a batch fails (e.g. a blocked recipient), the user can still approve the items that passed. The failed
item and everything that depends on it are dropped and reported; the remaining batch is re-validated. This is a
user-control decision: refusing the whole request would score poorly and frustrate legitimate use. **Exception:**
batches containing contract deployments/setup or pinned nonces stay all-or-nothing.

### 2.5 Accepted trade-offs

- **Non-atomic execution** for EOAs: each step is a separate transaction; confirmed steps cannot be rolled back.
  True atomicity would need batch execution via an ERC-4337 smart account (designed as track SA-0…SA-4, not built).
- The simulator trusts the RPC that serves the fork (§5.3).
- Simulation is a prediction for one block; the chain can change before signing.

---

## 3. Architecture and Implementation

### 3.1 Data contracts (`core/src/domain/`)

| Contract | Meaning |
|---|---|
| `ExecutionIntent` | What is proposed: request id, chain, account type/address, ordered steps (`native_transfer`, `erc20_transfer`, `contract_call`, `contract_deploy`, `contract_setup`), values, calldata, optional gas/fees/nonce, call annotations, `dependsOn`. Validated with zod. |
| Intent hash | `keccak256(JSON({domain:'wallet-agent.execution-intent.v1', intent: canonical}))` with fixed key order, lower-cased addresses/data, sorted `dependsOn` (`execution-intent.ts:181-240`). Binds every later artifact to exactly these steps. |
| `SimulationReport` | What happened on the fork: per-step status/reason/gas, aggregate gas, before/after/change balances, notices, checks. Validated with cross-field invariants. |
| `TransactionRequest` | The unsigned request handed to the wallet: `{stepIndex, dependsOn?, chainId, from, to, value, data, gas?, nonce?, maxFeePerGas?, maxPriorityFeePerGas?}`. |
| `ExecutionTicket` | Host-side lifecycle of an approved batch: `awaiting_approval → executing → succeeded / partially_succeeded / failed / rejected / expired`. Step statuses: `claiming, signing, submitted, confirmed, reverted, mismatch, skipped, failed`. |

### 3.2 Policy model (`core/src/policy/policy.types.ts`)

**Per-wallet policy** (`UserConfigurables`): `supportedOperations`, `allowedChains`, `customChains`,
`maximumTransactionAmounts`, `maximumPromptAmounts`, `maximumGasCosts {chainId, amount}`, `dailySpendingLimits`,
`monthlySpendingLimits`. Limits are `{chainId, asset: 'native' | ERC-20 address, amount (atomic units)}`.

**User-wide policy** (`AcrossWalletLimits`): `dailyTransLimitAcrossWallets`, `monthlyTransLimitAcrossWallets` —
stored as a row with `wallet_address = '*'` in `user_policy_configs`.

**Blocked recipients:** phonebook blocklist per (user, wallet).

**How the two levels combine:** both are evaluated **separately**, and either can deny. Consistency is enforced
**when saving** (`policy_validator.ts`): per wallet `transaction ≤ prompt ≤ daily ≤ monthly`; each wallet's limits must
fit within the account-wide limits (commit `c6fbede`). Writes require a password re-check valid for 5 minutes
(`POST /policy/unlock`).

**Rolling windows:** true rolling 24 h and 30 d windows (`batch-limits.ts:6-7`), summing **confirmed** transactions
only (`trxn_status.status='confirmed'`). Native amounts from the transaction value; token amounts from the receipt's
ERC-20 `Transfer` net debits (`token-spending.ts`). Amounts that cannot be decoded are logged `not_evaluated`.

**Contract calls:** decoded best-effort from **parameter tags** (`tagged-call.ts`): `recipient_address`,
`asset_address`, `amount_transferred`, `maximum_amount_transferred`, Uniswap `exactInputSingle` and `approve` are
understood; anything else is `not_evaluated`. There is no per-contract allowlist field.

### 3.3 Multi-stage enforcement

```
queued steps ─► per step: access check ‖ PRE-POLICY ─► simulate step on fork (cumulative)
             ─► (failed eligible step? drop it + dependents, rewind to checkpoint, continue)
             ─► PRE-BATCH limits on the surviving candidate
             ─► POST-POLICY gas check on the cumulative report
             ─► reviewer (report 03) ─► ticket
```

**Per-step pre-policy** (`pre-policy.ts:10-81`), stops at first failure:

| Code | Check |
|---|---|
| `EMPTY_BATCH`, `DUPLICATE_TASK_ID` | Structural |
| `UNSUPPORTED_OPERATION` | Operation kind allowed by `supportedOperations` |
| `UNSUPPORTED_CHAIN` | Chain in `allowedChains` |
| `UNSUPPORTED_ACCOUNT_TYPE`, `INVALID_ACCOUNT_ADDRESS` | Account (eoa / simple / kernel) |
| `INVALID_RECIPIENT`, `RECIPIENT_BLOCKED` | Recipient and every tagged additional recipient vs blocklist |
| `TRANSACTION_LIMIT_EXCEEDED` | Per-transaction cap on amount, tagged spending **and approvals** |

**Pre-batch** (`evaluateBatchLimits`, `batch-limits.ts:237-286`): totals per (chain, asset) over the whole candidate
(approvals excluded) → `PROMPT_AMOUNT_LIMIT_EXCEEDED`, `DAILY_SPENDING_LIMIT_EXCEEDED`,
`MONTHLY_SPENDING_LIMIT_EXCEEDED`, across-wallet daily/monthly. This is what defeats **splitting**: ten small
transfers in one prompt are summed. Missing history or any exception → **deny** (`BATCH_LIMIT_UNAVAILABLE`) — fails
closed.

**Post-policy** (`post-policy.ts:22-54`): simulated **maximum gas cost** vs `maximumGasCosts[chainId]` →
`GAS_LIMIT_EXCEEDED`. Runs once on the final cumulative report.

**Result mapping:** policy failures become a fixed safe message for the model (`policy-engine.adapter.ts:95-105`); the
raw reason (which can contain the user's private phonebook notes) stays host-only. `USER_APPROVAL`-severity findings
are treated as denials (there is no "ask the user to override" path). Policy denials are terminal for that run
("do-not-retry"); only infrastructure simulator errors (`RPC_UNAVAILABLE`, `FORK_START_FAILED`, `SIMULATION_TIMEOUT`,
`SIMULATOR_BUSY`) are retryable.

| Security problem | How policy helps |
|---|---|
| AI generates an excessive amount | Transaction and per-prompt limits |
| AI selects an unsupported chain | `allowedChains` |
| Transfer to a malicious recipient | Blocklist incl. tagged recipients inside contract calls |
| Many small transactions | Per-prompt aggregate + rolling daily/monthly |
| Spending across several wallets | Across-wallet limits |
| Excessive gas / gas spike | Post-simulation max-gas check |
| Unlimited approval | Approvals counted against the per-transaction cap (see limitation P1) |

### 3.4 Simulator architecture (`core/src/simulator/`)

```
ExecutionIntent ─► ForkSessionPool ─► private Anvil process (own PID, own loopback port)
                       │                 fork state ◄── upstream RPC (lazy, pinned block)
                       │                 EVM runtime   checkpoints (evm_snapshot)
                       └─► EoaSimulationSession.runStep(N) ─► EoaExecutor (impersonate EOA, submit, mine, poll)
                                                           ─► report builder ─► SimulationReport (intentHash, sessionId)
```

- **One private fork per request** (`session-pool.ts:63-73`): ≤ `SIMULATOR_MAX_SESSIONS` (4) concurrent; waiting
  requests time out with `SIMULATOR_BUSY` after 10 s; per-step timeout 30 s; session lifetime 120 s.
- **Loopback only** (`127.0.0.1`/`localhost`, enforced in code and config).
- **Impersonation instead of keys:** `anvil_impersonateAccount` on the local fork — the simulator never has the user's
  private key and never broadcasts.
- **Sequential, cumulative:** step N runs on the state left by steps 1…N−1 (approve → swap works).
- **Revert reasons:** replayed read-only at the previous block and mapped to a fixed vocabulary of 15 codes
  (`not_enough_eth`, `not_enough_tokens`, `nonce_mismatch`, `fee_too_low`, `gas_too_low`, `token_refused`,
  `contract_reverted`, `recipient_refused`, `intent_check_failed`, `receipt_timeout`, `out_of_gas_or_unknown` …).
  Raw revert text is never shown to the model.
- **Only EOAs** can be simulated; `simple`/`kernel` smart accounts fail with `INVALID_INTENT`.
- **One chain per process** (`SIMULATOR_CHAIN_ID`).

### 3.5 Incremental checkpoint recovery

Each successful step creates a checkpoint. If an eligible step fails, the orchestrator removes it and its dependants,
finds the **longest reusable prefix** (identical kind, to, value, data, nonce, gas, fees, dependsOn — and successful
policy/simulation records; `reusablePrefixLength`, `orchestrator.ts:803-819`), and **rewinds the same fork** to that
checkpoint (`rewindTo`, `eoa-session.ts:192-273`) instead of starting a new fork and replaying everything.

Example — 4 steps, T2 fails, T3 depends on T2:

| Step | Operation | Result |
|---|---|---|
| T1 | executed, checkpoint C1 | kept |
| T2 | fails | dropped (reason recorded) |
| T3 | depends on T2 | dropped without execution (`dependency_failed`) |
| T4 | restore C1, execute | kept if it succeeds |

Cost: cumulative replay needed `A_old = (f+1)·n − f(f+1)/2` transaction executions for `n` steps and `f` failures
(O(n²) when f ∝ n) and `f+1` Anvil processes; incremental recovery needs at most `n` executions and **1** process.
Missing checkpoints or a failed restore mark the session broken (`RESTORE_FAILED`) and abort preparation — never
continue on uncertain state. (Measured end-to-end latency savings ["INFO MISSING"]; the analysis counts executions,
not wall-clock time.)

**Droppable failures:** a simulated revert/rejection, or a per-step pre-policy denial with `recipient_blocked`,
`transaction_limit_exceeded` or `unsupported_operation`. **Never droppable** (whole preparation stops): pinned
nonces, contract deploy/setup batches, infrastructure/access/integrity errors.

### 3.6 Intent-to-effects verification (report contents)

- Before/after native and token balances of the account; `change = after − before` enforced by schema.
- ETH is expected to drop by sent value + gas (self-transfers: gas only).
- Schema invariants (`simulation-report.ts`): consecutive step indexes; `failedStep` = first reverted/rejected step;
  gas totals = sum of steps; success ⇒ no failed step; `not_run` ⇒ zero gas; a failed intent check fails the last step.
- **Notices** (fixed vocabulary of 18, `report-adapter.ts:20-39`): `balance_changes_unexplained`,
  `eth_change_unexplained`, `unexpected_token`, `unexpected_token_change`, `events_disagree_with_balance`,
  `recipient_receives_less` (fee-on-transfer tokens), `recipient_is_contract`, `recipient_is_delegated` (EIP-7702),
  `duplicate_symbol`, `symbol_hidden`, `token_balance_unavailable`, `contract_effects_not_fully_checked`,
  `contract_created`, `created_token`, `intent_check_failed` …
- Integration fixtures include deliberately malicious tokens (transfer fees, misleading events, unexpected transfers,
  malformed metadata) to prove the notices fire.

### 3.7 Execution integrity and authorisation binding

**Binding at publish** (`core/src/transactions/reviewed-execution.ts:89-117`):
- the reviewed candidate's hash must equal the simulated `intentHash` and the serialised `transactionRequests` must
  match → else `SIMULATION_MISMATCH`;
- the review must be fresh and the **policy fingerprint** (SHA-256 over the user's policy rows and blocklist) unchanged
  → else `REVIEW_EXPIRED` (re-simulate and re-review);
- the ticket gets the remaining TTL (`EXECUTION_TICKET_TTL_MS`, 15 min).

**Step protocol** (`core/src/execution/execution.service.ts`; routes `claim → authorize → submit`): strict ordering;
a step whose `dependsOn` parents are not confirmed cannot be claimed; one active wallet request per (chain, account)
(`wallet_request_pending`); a wallet rejection skips the step and its dependants.

**Verification of what was actually mined** (`core/src/execution/viem-verifier.ts`):

| Check | Failure |
|---|---|
| `tx.from == request.from` | `wrong_sender` (tx not for this ticket) |
| `receipt.blockNumber > simulatedBlock` | `mined_before_simulation` (stale/unrelated hash) |
| `chainId`, `to`, `value`, `data` equal; `nonce`, `gas`, fee fields equal **when pinned** | `tx_mismatch_<field>` → step `mismatch`, all remaining steps skipped, ticket `failed` |
| Receipt status | `reverted` / `confirmed`; token spending recorded for limits |
| Speed-up / replacement | Followed via `onReplaced` |
| Timeout / not found | `pending` (not failed); RPC error → `unavailable` |

A background `StepWatcher` re-checks submitted steps (backoff 1 s → 30 s) and resumes after restarts. Reconciliation
scans recent blocks; without a pinned nonce a match is only `possible_match`, never auto-attached.

**Final status:** any mismatch → `failed`; all confirmed → `succeeded`; some confirmed → `partially_succeeded`
(`partial_execution`); all skipped → `rejected`.

**If parameters change after approval:** before publish → refused (fingerprint/hash). After the ticket exists →
requests are immutable; a wallet that alters a fixed field produces `mismatch`. Policy edits after ticket creation do
not re-check an existing ticket (limitation P6).

---

## 4. Information Access and Authority

| Party | Sees | Authority |
|---|---|---|
| Policy engine | Real amounts, recipients, history of confirmed spending | Deny only |
| Simulator (local Anvil) | Real calldata, account, recipients | Executes on a **local copy**; no key; no broadcast |
| Upstream fork RPC (provider) | **Every account/storage slot the simulation reads**, the user's address, block number, client IP — but **not** the simulated transactions themselves | Read-only |
| Execution verifier | Mined transactions/receipts via the configured RPC | Marks status; cannot sign |
| Model | Fixed-vocabulary summary only (statuses, notices, gas) | None |

No component here holds a private key. The server never signs for the wallet path; the `run()` path's approval and
wallet adapters are wired to refuse in production (`core/src/mcp/host_runtime.ts:504-505`).

---

## 5. Security Guarantees

### 5.1 Deterministic (hold even if every LLM is compromised)

- Per-transaction, per-prompt, daily, monthly, across-wallet and gas limits; blocked recipients; allowed chains
  (subject to limitation P1 for contract calls).
- Every batch simulated before any ticket exists; simulation evidence hash-bound to the exact steps.
- What the wallet signs is compared field-by-field with what was approved; mismatches stop the ticket.
- Dependent steps never execute after a failed prerequisite.
- Policy can only be changed by the user (password-gated, UI only).

### 5.2 Depends on user judgement

- Reading the decoded transaction, asset changes and notices in the approval card.
- Choosing sensible limits (an unconfigured wallet is unrestricted — limitation P2).

### 5.3 RPC trust assumption

The fork, the policy history, the verifier and the wallet preflight all read from RPC endpoints the user configures.
A **malicious RPC** could fabricate balances, contract state or receipts: the simulation would then be consistent with
the lie, and the verifier could be told a transaction confirmed. Mitigations: the RPC is user-chosen and replaceable
(including a self-run node); the wallet uses its own RPC for signing; on-chain finality is the ground truth. Not
implemented: cross-checking two independent RPCs or light-client verification ["INFO MISSING"/future work].

---

## 6. Evaluation and Limitations

### 6.1 Test evidence (run during this report's preparation, 4 Dec, HEAD `924fc41`)

| Suite | Result |
|---|---|
| Integration, real local Anvil (`RUN_SIMULATOR_E2E=1 RUN_EXECUTION_E2E=1`): simulator 19, execution 11, Autopay 24 (+1) | **55 / 55 pass** (~21 s) |
| Unit: policy 43, orchestrator 92, simulator 138, execution 44, domain 21, Autopay 11 | **344 / 349 pass, 5 fail** (~12.5 s) |

Simulator integration coverage: native and ERC-20 transfers with state restoration; crashed fork replaced; reverts
and rejections classified; malicious-token behaviours reflected in notices; contract and EIP-7702 recipients
classified; dependent multi-step state; separate sessions isolated; processes terminated; incremental recovery under
concurrency (two parallel requests, distinct PIDs/ports, one checkpoint restoration each, zero prefix
re-executions).

The **5 failing unit tests** share one cause — limitation P1 below. (Earlier documents quoted "19/19 integration" and
"111/111 unit"; 19/19 is reproduced above; the 111 figure has no artifact in the repo.)

### 6.2 Limitations

| # | Limitation | Evidence | Impact | Fix direction |
|---|---|---|---|---|
| P1 | **Contract calls bypass operation, chain and amount/approval caps.** A "smart-contract mode" branch in pre-policy skips `supportedOperations`, `allowedChains`, invalid-recipient and all amount/approval limits for `contract_call/deploy/setup`; only account and blocklist checks remain (`pre-policy.ts:22-52`). | 5 failing unit tests (`contract-call.test.ts:62,71`, `parameter-tags.test.ts:30,44`, `swap-tagged-call.test.ts:23` — an approval above the per-tx cap is allowed) | A large approval or token transfer encoded as a contract call is not limited by policy; simulation, reviewer and wallet remain | Restrict the bypass to deployments generated in Smart Contract Mode, or remove it; re-run the 5 tests |
| P2 | **No policy configured = unrestricted** (`policy-engine.adapter.ts:79-93`) | Code | Fails open for a new wallet | Ship a conservative default policy |
| P3 | Pending (unconfirmed) transactions are not replayed on the fresh fork | Code (fork starts at `latest`) | "Spend 95 of 100" pending + "spend 10" simulates OK, fails on chain | Queue-lock per (chain, account) (short term) or replay pending tickets onto the fork |
| P4 | WETH `deposit()` shows −1 ETH and no WETH received | Only ERC-20 `Transfer` logs discover tokens | Misleading report (failure G14) | Decode `Deposit`/`Withdrawal`, or diff known token balances |
| P5 | Anvil inherits the full backend environment and receives the fork URL in argv | `chain-fork.ts:361-366,476` | An RPC key in the URL is visible in process listings | Pass a minimal env; use an env var for the URL |
| P6 | Policy changes after a ticket exists don't re-check it; simulation can go stale before signing | Code; TTL 15 min bounds it | Small window | Re-check policy at claim time |
| P7 | Post-policy daily-spend check disabled ("V2 TODO") | `post-policy.ts:30-35` | Covered by pre-batch | — |
| P8 | Spending windows count only *confirmed* transactions | Repository query | Pending spends don't count against limits | Count submitted steps too |
| P9 | Smart accounts (simple/kernel) cannot be simulated; no atomic batches for EOAs | Code | Multi-step requests are non-atomic | ERC-4337 track SA-0…SA-4 |
| P10 | One chain per simulator process; max 4 concurrent forks | Config | Throughput/multichain | Per-chain pools |
| P11 | Tagged-call decoding relies on model-supplied tags | `call-annotations.ts:4` | Untagged arguments are `not_evaluated` | Decode known ABIs independently |
| P12 | Reorgs after 1 confirmation not handled | Code | Rare | Confirmations > 1 |

### 6.3 Resource usage

Each simulation spawns one Anvil process; default pool ≤ 4 concurrent. Per-session RAM/CPU and real-network latency
were not measured ["INFO MISSING"]. The team's measurement put chain operations below ~1 s against ~4.6 s of LLM time
per request.

### 6.4 Reproduce

```bash
cd core
npm test                                                   # unit tests
RUN_SIMULATOR_E2E=1 npm run test:sim-e2e                  # simulator integration (needs anvil on PATH)
RUN_EXECUTION_E2E=1 npm run test:execution-e2e            # execution/verifier integration
npm run test:autopay-vault                                 # Autopay vault contract + flow
npm run sim -- <intent.json>                              # one-shot CLI simulation (add --steps for sessions)
```

### 6.5 Documentation drift

`docs/spec/simulator.md` §13 says snapshot rollback is unused (contradicted by §10 and `rewindTo` in code);
`docs/spec/execution.md` and `execution-http.ts` mention an `/approve` route that does not exist; `docs/spec/policy.md`
says an empty `supportedOperations` denies every contract call (it does not — P1); `docs/spec/autopay.md` gives stale
test counts (10/8 vs 13/10).
