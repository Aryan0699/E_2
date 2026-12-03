# Autopay

Pay without a wallet prompt for each payment, **without this system ever holding the key to the user's funds or
having unchecked authority to sign.**

| | |
|---|---|
| Current design | **v2: user-owned `AutopayVault` contract + local gas-only executor + local soft policy** (branch `autopay-v2`) |
| Rejected design | v1: server-held autopay wallet (kept below as a tested-and-rejected design) |
| Code | `core/src/autopay/*`, contract `core/src/autopay/vault/AutopayVault.sol`, routes `core/src/http/routes/autopay.routes.ts`, UI `frontend/src/features/autopay/*` |
| Tests | `core/test/integration/autopay/*` (anvil: contract, full backend flow, simulation), `core/test/unit/autopay/autopay.test.ts`, `frontend/src/features/autopay/__tests__/*` |

---

## 1. Why v1 was rejected

### 1.1 What v1 did

The backend generated its own EOA per user and chain (the "autopay wallet"). The user funded it, turned Autopay on with
a passphrase, a budget, a per-transaction cap and a duration, and received a session token (`aps_…`). Opted-in chat
requests were then signed **by the backend** with that wallet's key. The key was stored encrypted:
`AES-GCM(DEK)`, with the DEK wrapped under `HKDF(KEK ‖ passphrase-key)` and `HKDF(KEK ‖ session token)`, the KEK in the
OS keyring. The budget, per-transaction cap, expiry and opt-in were enforced **in backend code**.

### 1.2 Why it fails the problem statement

The PS eligibility gate is pass/fail: *"Submissions that require your team to hold users' private keys or give your
server unchecked authority to sign will not be eligible."* v1 fails it on both counts, and the v1 spec said so itself:

| v1 property | Problem |
|---|---|
| The user's autopay funds sat in an EOA whose key the server generated and held | "server holds users' private keys" |
| While a user was armed, the core process held the KEK **and** the raw session token, so it could decrypt the key and sign anything (v1 spec §2.3) | "unchecked authority to sign": the limits were code, not cryptography |
| ERC-20 transfers carried `value = 0`, so the budget ignored them; the whole token balance could move (v1 §8.2) | The budget did not bound token payments |
| Policy and the blocked list were keyed by the autopay wallet's address, which never had a policy row (v1 §8.1) | User limits silently did not apply |
| `/autopay/reveal` exported the private key; `/autopay/withdraw` swept by passphrase | More server-side key handling |

Hardening v1 (HSMs, shorter TTLs, more checks) would not change the core fact: **a server-side key with unbounded
on-chain power**. So the design was replaced, not patched.

---

## 2. Alternatives considered

| Option | What it is | Verdict |
|---|---|---|
| **Pre-signed transactions** | The user signs N transactions ahead; the server only broadcasts | Zero signing authority, but rigid: fixed nonce, gas and amount, and it breaks if the user sends anything else. Fine for fixed schedules only |
| **EIP-712 / Permit2 signature transfers** | The user signs an off-chain permit per payment; a relayer submits it | ERC-20 only, and still one signature per payment |
| **Shared singleton vault** (one contract for all users) | Same rules as v2, but one deployment holding everyone's funds | Rejected: one bug drains everyone, and someone (us) must deploy and publish it per chain |
| **ERC-4337 session keys** (Kernel, Biconomy, Safe modules) | A smart account with a policy-scoped session key | Needs a smart account and a bundler (a third-party provider unless self-run); heavier for the user |
| **EIP-7702 + ERC-7710/7715 delegations** (e.g. the MetaMask Delegation Framework) | The user's EOA grants a caveat-scoped delegation | Keeps funds in the EOA and is the natural upgrade path, but needs a 7702-capable wallet and chain plus framework contracts. Noted as future work |
| **Keeper networks** (Gelato, Chainlink Automation) | A third party triggers payments | A trusted intermediary; the PS FAQ caps "User control" at 5/20 |
| **Per-user vault (chosen)** | The user's wallet deploys its own small vault; a local executor key may only call one bounded function | Works with any EOA wallet and on any chain the user picks, needs no provider, and is easy to audit and test |

---

## 3. v2 design

```
User's wallet (MetaMask) ──deploys & owns──► AutopayVault (per user, per chain)   ← holds the autopay funds
        │  only the owner: set/raise limits, add/remove recipients,                 enforces the HARD policy
        │  expiry, cooldown, deposit, withdraw, revoke                              on every payment
        │
        │                       executeAutopay(token, to, amount, ticketRef)   ← the ONLY thing it can call
        │                                   ▲
This app (self-run)                         │
  executor key (gas only, sealed under the OS-keyring master key) ──────────────┘
  soft policy (local, ⊆ hard policy)  ·  router  ·  executor loop  ·  audit
```

### 3.1 The contract: `AutopayVault.sol`

* `owner` = `msg.sender` of the deployment, i.e. the user's wallet. It is set once and has no setter.
* **Hard policy:**
  * `executor` (one address), `active`, and `expiry` (unix seconds);
  * `minInterval`: the cooldown between two payments **to the same recipient** (`lastPaid[recipient]`);
  * the recipient allowlist;
  * per token (`address(0)` = ETH): `maxPerTx`, `periodLimit` and `periodDuration`, with `periodStart` and
    `spentInPeriod` tracked on chain.
* **`executeAutopay`** has `msg.sender == executor` and checks, in order: active → not expired → recipient allowed →
  amount > 0 → token enabled → `amount ≤ maxPerTx` → cooldown → period rollover → `spent + amount ≤ periodLimit` →
  balance. It is checks-effects-interactions, `nonReentrant`, uses `SafeERC20`, and emits
  `Executed(token, to, amount, ticketRef)`.
* **Owner-only:** `deposit`, `withdraw`, `setTokenLimits`, `disableToken`, `add/removeRecipients`, `setExpiry`,
  `setMinInterval`, `setExecutor`, `setActive`, `revoke` (cannot fail), and `revokeAndWithdraw(tokens)`.
* **`updatePolicy(PolicyUpdate)` (payable):** every owner change at once, so **one wallet prompt** covers limits
  (set, raise, lower or add a token), disabling tokens, adding and removing recipients, expiry, cooldown, a new executor,
  and on/off. `msg.value` is deposited in the same transaction. The UI's "Change on chain" tab is a single draft that
  compiles to this one call.
* **The executor can never be a recipient** (enforced on chain in both directions), so it can never pay itself.
* It has no upgradeability, no `delegatecall` and no arbitrary call, so **the executor can only move funds as a transfer
  to an allowlisted recipient.**
* **Setup is one transaction:** the payable constructor takes the executor, expiry, cooldown, recipients and per-token
  limits, so deploy + configure + ETH deposit happen in one wallet prompt. ERC-20 deposits add approve + deposit.
* **Recognition:** `owner` is plain storage (no immutables), so every genuine vault has the **same runtime code hash**.
  The backend accepts a vault only if `keccak256(code) == runtimeCodeHash`, `owner() == the user's wallet` and
  `executor() == this device's executor`.
* Errors are named (`RecipientNotAllowed`, `ExceedsMaxPerTx`, `PeriodLimitExceeded`, `CooldownActive`, `Expired`,
  `Inactive`, `NotExecutor`, …) and are mapped to readable reasons.

### 3.2 Chain and deployment

* **One vault per (user, chain)**, deployed by the user's own wallet during **first-time setup** for that chain (the
  wizard's final step).
* **Restart instead of redeploy.** A contract cannot be deleted. After a revoke, or when the vault is empty and the
  user stops using it, this device drops its local record (automatically when it detects a revoke). The setup screen
  then offers to **restart** the vault: `POST /autopay/reuse` creates a new local executor, the owner signs one
  `updatePolicy({executor, active: 1})`, and `confirm` verifies it. "Revoke and withdraw" is offered only when the vault
  holds funds; an empty vault gets a free "Stop using this vault". Turning Autopay off and on again, local edits and on-chain updates **never redeploy**. A redeploy
  is only needed if the contract code itself changes.
* The setup wizard has a **network selector, defaulting to the connected chain**. Choosing another chain asks the
  wallet to switch first. The executor needs gas on that chain.
* Chat uses Autopay only on the network of the signed-in session. The option is disabled when that chain has no active,
  un-paused vault.
* **Simulation:** the simulator forks the selected chain at the latest block, so the user's vault (and its current
  policy) is on the fork at the same address. A transfer "from the vault" is simulated by impersonating the vault, and
  since a contract never pays its own gas on the real chain, **contract accounts are simulated gas-free** (base fee 0,
  fee 0). The vault's simulated balance change is then exactly the payment, and a token-only vault is not refused for
  lacking ETH (`core/src/simulator/eoa/eoa-executor.ts`).

### 3.3 The local executor key

* It is created during setup by the user's own instance, one per (user, chain), and is **gas only**: it never holds the
  user's funds. The UI shows its balance and offers a one-click top-up from the user's wallet.
* It is sealed under the master key: `AES-GCM(DEK)`, with the DEK under `HKDF(KEK)`. The GCM additional data binds it
  to its record, user, address and chain (`autopay.crypto.ts`, envelope v3). No passphrase or session token is needed,
  because the on-chain ceiling is the protection, and an unattended key is safe *because* it is bounded.
* `AutopayKeystore.sendVaultCall` refuses anything except `executeAutopay` on this user's active vault from this
  executor with value 0. There is no export, sweep or reveal path.

### 3.4 Two policy layers

| | Hard policy | Soft policy |
|---|---|---|
| Where | The vault contract | Local DB (`autopay_soft_policies`) |
| Who changes it | Only the owner's wallet (gas) | The user on the Autopay page (no gas) |
| Enforced by | The contract, on every payment | The access layer, before a request is built and before each send |
| Rule | It is the ceiling | Must be ⊆ hard: caps ≤, expiry ≤, cooldown ≥, recipients and tokens ⊆ |

`clampToHard` runs on every sync. If the owner lowers the hard policy on chain, the soft policy is tightened to fit and
audited as `soft_policy / clamped_to_hard`. Raising the hard policy never raises the soft one.

**The two update modes in the UI:**

* **Local update (no gas):** tighten caps, shorten expiry, lengthen the cooldown, pause, uncheck recipients or tokens.
  Re-enabling or relaxing **up to** the on-chain values is allowed. Anything above them is refused with "use On-chain
  update".
* **Change on chain (wallet, ONE transaction):** edit token limits (or add or remove tokens), recipients, expiry and
  cooldown, optionally add ETH, review the list of changes, and sign once (`updatePolicy`). Deposits, withdrawals and gas
  top-ups are in the Funds tab. After each receipt the page calls `POST /autopay/sync`.
* **Readiness:** status reports `ready` and a `notReady` reason (`autopay_paused`, `autopay_executor_no_gas`,
  `vault_expired`, `vault_revoked`, …). An executor without enough ETH for one payment at today's gas price is shown as
  "Needs gas", not "On". Chat refuses Autopay for that reason too, before anything is built.

### 3.5 Flow of a payment

```
chat.send { executionMode: "autopay" }           ← the per-message option; no secret travels any more
  host: user's ACTIVE, un-paused vault for the session chain, owned by the session wallet? else 409 AUTOPAY_NOT_SET_UP/PAUSED
  host scope { executionMode: 'autopay', autopaySessionRef: <vault record id> }      (the model never sees or sets it)

builder → reference gate (core process, autopay.reference-gate.ts):
  1. every step a plain ETH transfer or an exact ERC-20 transfer()?        (swaps, approvals, calls → refused)
  2. soft check (recipient, token, per-payment cap, period incl. on-chain spending, per-recipient cooldown, pause, expiry)
  3. THE HARD CHECK: eth_call executeAutopay(...) from the executor against the live vault (no gas, nothing sent)
     + for several payments in one request, their SUM against the on-chain window and cooldown
  ok  → account := the vault, chain := its chain
  not → AUTOPAY_NOT_ELIGIBLE with the reason; NOTHING is built. The user can resend without Autopay to sign it in their wallet.
→ policy (the vault is mapped to its OWNER's policy and blocked list) → simulation (as the vault, gas-free) → intent reviewer → ticket

AutopayExecutor (core process, every AUTOPAY_POLL_INTERVAL_MS):
  candidate = awaiting_approval ticket tagged with an active vault, account = that vault, not yet claimed
  already claimed? → never touched again
  re-check eligibility (soft + eth_call) → claimExecution (once per ticket)
  per step: claimStep → authorizeWallet → keystore.sendVaultCall(executor → vault.executeAutopay(token,to,amount,ticketRef))
            → submitStep → verifyStep (the verifier maps the ticket's "vault → recipient" request to the exact executor call)
  report + audit; any failure ends the ticket with a reason; restart → unfinished executions are marked interrupted, never re-sent
```

**Why the eligibility check runs twice:** the contract enforces the rules again at mining time, so the access-layer check
is not what keeps funds safe. Checking first means a request that would revert is refused up front with a clear reason,
and the executor never wastes gas on a revert.

**Fallback:** a request that does not fit is refused before anything is built, and the reason goes back to the user.
It is never silently switched to the wallet, and never silently paid.

### 3.6 Verification on chain

The ticket's request stays "vault → recipient", which is what the user saw and what was simulated. The verifier hook
`autopayExpectedTransaction` (used by both the core and MCP processes) maps it, **for Autopay tickets only**, to the
exact transaction that must be mined: `from = executor, to = vault, value = 0, data = executeAutopay(token, to, amount,
ticketRef)`, where `ticketRef = keccak256(ticketId, stepIndex, request)`. Any difference is a mismatch, and a
transaction from another sender is `not_for_ticket`. Token-spending evidence is read for the vault.

### 3.7 Auditability

* **On chain** (the source of truth): `Configured`, `TokenLimitsSet`, `TokenDisabled`, `RecipientAdded/Removed`,
  `ExpirySet`, `MinIntervalSet`, `ExecutorSet`, `ActiveSet`, `Deposited`, `Withdrawn`, `Executed(…, ticketRef)` and
  `Revoked`. Served by `GET /autopay/events`.
* **Local, append-only** `autopay_audit` (SQLite triggers forbid UPDATE and DELETE):
  * setup: `executor_created`, `vault_active`, `vault_rejected_<reason>`, `forgotten`;
  * changes: `toggle paused/resumed`, `soft_policy updated` (with a diff), `refused_above_hard`, `clamped_to_hard`,
    `hard_policy synced`;
  * routing and execution: `route autopay_eligible / <reason>`, and `execute claimed / succeeded / <reason>`.
* A **per-ticket report** (`autopay_results`) records what was attempted, simulated and mined, the executor's gas, and
  the reason for any failure.
* The **Activity** tab shows payments, on-chain events and the local trail side by side, so the PS question "what the
  model proposed → what the user authorised → what was signed" can be answered per payment.

---

## 4. Trust model: what each party can do

| Party | Can | Cannot |
|---|---|---|
| **User's wallet (owner)** | Everything: deploy, set or raise limits, add recipients, withdraw, revoke (one tx) | n/a |
| **This app, fully compromised** (it has the master key, so the executor key) | Pay **allowlisted recipients**, at most `maxPerTx` per payment, `periodLimit` per token per period, once per `minInterval` per recipient, until `expiry` | Pay anyone else, raise any limit, add a recipient, extend expiry, change the executor, withdraw, touch the user's wallet. **Worst case = the remaining period budget, not the balance** (tested, §6) |
| **The model / prompt injection** | Propose transfers in a message the user sent **with** the Autopay option; these still pass the soft check, the vault check, policy, simulation and the intent reviewer | Turn Autopay on, change any rule, choose the vault or account (host-set), or use Autopay for swaps or calls |
| **Database thief** | Read ciphertext and public data | Open the executor key (it needs the OS-keyring master key) |
| **Public chain observers** | See the vault, its owner, its executor, the allowlist and every payment | n/a (see §5) |

---

## 5. Limitations and trade-offs

1. **Public data.** The allowlist, the owner ↔ vault ↔ executor link and every payment are public. A possible mitigation
   is salted recipient hashes in the contract, so the list is revealed only at first payment; not implemented.
2. **Fixed period windows** allow up to 2× `periodLimit` across a window boundary. The per-recipient cooldown narrows
   this. A sliding window costs more gas.
3. **Funds must be moved into the vault.** That is the price of an EOA-compatible design. EIP-7702 + ERC-7710
   delegations would keep them in the EOA (§2).
4. **Transfers only.** Swaps or contract calls cannot be bounded on chain without an oracle, so they always need the
   wallet. This is intentional.
5. **Spending-history limits** in the policy engine (daily or monthly across past transactions) count vault payments
   under the vault address, not the owner's wallet history. Per-transaction and per-prompt limits do use the owner's
   policy. The vault's own period cap is the binding limit.
6. **Several payments in one request:** the contract checks each one; the router also checks their sum against the
   on-chain window. Between the check and mining, another payment could use up the window, in which case the later
   step reverts (funds safe, gas spent).
7. **Fee-on-transfer tokens:** the cap counts the amount sent, not the amount received.
8. **The executor needs gas on each chain**, and the user tops it up. A low-gas warning is shown.
9. The v1 tables (`autopay_wallets`, `autopay_sessions`, `autopay_ledger`, `autopay_executions`) are **left in place
   and unused**, so funds in an old v1 wallet are not lost. v2 never reads or writes them.

---

## 6. Evidence: v1 vs v2 under the same attacks

| Attack | v1 (server-held wallet) | v2 (vault) | v2 evidence |
|---|---|---|---|
| Backend compromised, attacker sends to their own address | Succeeds: key decrypted, balance drained (v1 spec §2.3, documented) | **Reverts** `RecipientNotAllowed` | `vault.integration.test.ts` › ATTACK |
| Drain the ETH balance in one tx | Succeeds | **Reverts** `ExceedsMaxPerTx` | same |
| Drain the ERC-20 balance | Succeeds (budget ignored tokens, §8.2) | **Reverts** `ExceedsMaxPerTx` (per-token caps) | same |
| Spam an allowlisted recipient | Bounded only by the code budget | **Reverts** `CooldownActive` | same |
| Rotate recipients to beat the cap | Bounded only by the code budget | **Reverts** `PeriodLimitExceeded`; total loss = `periodLimit` | same (asserts the loss = 0.2 ETH of 1 ETH) |
| Executor raises limits, adds itself, withdraws, swaps the executor, extends expiry | n/a (the server *was* the owner) | **Reverts** `NotOwner` for each | same |
| After the owner revokes | n/a | **Reverts** `NotExecutor` | same; `autopay-flow` › pause/revoke |
| Prompt asks to pay a non-allowlisted address | Policy did not apply to the autopay wallet (§8.1) | Refused before build: `AUTOPAY_NOT_ELIGIBLE` | `autopay-flow` › routing |
| Prompt asks for a swap or approval via Autopay | Would execute if within the code budget | Refused: transfers only | `autopay-flow` › routing |
| Soft policy says yes, vault says no | n/a | Refused: the eth_call to the vault is the hard check | `autopay-flow` › "the vault contract is the hard check" |
| A look-alike contract or someone else's vault | n/a | Refused: code hash and owner check | `autopay-flow` › recognition |
| Mined transaction differs from the ticket | n/a | `not_for_ticket` / mismatch | `autopay-flow` › verifier |
| Turn Autopay on or raise limits from chat | v1 needed the UI too | No chat path at all; the old token field is refused | `ws-chat.test.ts`, `chat.service.test.ts` |

Reproduce (in `core/`, needs `anvil`):

```
npm run test:autopay-vault          # contract (10), backend flow (8), simulation as the vault (1)
node --import tsx --test test/unit/autopay/autopay.test.ts
```

---

## 7. Interfaces

### 7.1 REST (`user` actor only; agent tokens refused; `Cache-Control: no-store`)

| Route | Body / query | Result |
|---|---|---|
| `GET /autopay?chainId=` | | `{available, chainId, hasRpc, state: none\|pending\|active, vault, hard, soft, chainError}` |
| `GET /autopay/abi` | | The vault ABI (the page encodes the owner's own calls) |
| `POST /autopay/prepare` | `{chainId, expiry, minInterval, recipients[], tokens[{token,maxPerTx,periodLimit,periodDuration}], depositWei}` | `{recordId, executorAddress, deploy: {data, value}}` for the user's wallet to send |
| `POST /autopay/confirm` | `{chainId, txHash \| vaultAddress}` | Status. 422 `VAULT_NOT_RECOGNIZED` unless the code hash, owner and executor match |
| `POST /autopay/sync` | `{chainId}` | Status after re-reading the hard policy (soft clamped) |
| `POST /autopay/soft` | `{chainId, policy}` | Status. 422 `SOFT_POLICY_TOO_LOOSE` with the violations |
| `POST /autopay/pause` | `{chainId, paused}` | Status |
| `POST /autopay/forget` | `{chainId}` | Archives the local record (funds stay in the vault) |
| `GET /autopay/results`, `/results/:ticketId`, `/audit`, `/events` | `chainId`, `limit` | Reports, local trail, on-chain trail |

### 7.2 Data (migration 49 `autopay_vaults`)

| Table | Notes |
|---|---|
| `autopay_vaults` | `id` (64 hex = the host's `autopaySessionRef`), user, chain, owner, vault address, executor address, executor key ciphertext, `status pending\|active\|archived`, `paused`. One live record per (user, chain) |
| `autopay_soft_policies` | JSON soft policy per vault |
| `autopay_vault_executions` | One row per ticket, `claimed→sending→sent→succeeded\|failed`, so a ticket is executed at most once |
| `autopay_results`, `autopay_audit` | Shared with v1 (`wallet_id` holds the vault record id) |

### 7.3 Configuration

| Env | Default | Meaning |
|---|---|---|
| `AUTOPAY_ENABLED` | `false` | Master switch |
| `AUTOPAY_MASTER_KEY_BACKEND` / `AUTOPAY_MASTER_KEY_FILE` / `AUTOPAY_KEYRING_SERVICE` | `os-keyring` | Where the master key that seals executor keys lives |
| `AUTOPAY_POLL_INTERVAL_MS` / `AUTOPAY_STEP_TIMEOUT_MS` | 2000 / 300000 | Executor loop and per-step wait |

The v1 variables (`AUTOPAY_ARM_TTL_MS`, `*_PASSPHRASE_*`, `AUTOPAY_MAX_SESSION_MS`, `AUTOPAY_MAX_BUDGET_WEI`,
`AUTOPAY_MAX_TX_WEI`, `AUTOPAY_GAS_RESERVE_WEI` and `AUTOPAY_REVEALS_PER_HOUR`) are gone. Limits now live in each
user's vault, set by their own wallet.
