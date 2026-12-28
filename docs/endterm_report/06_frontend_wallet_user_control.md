# 06 — Frontend, Wallet Integration, User Control and Autopay

> **Component scope.** The React web client (`frontend/src/`), the authentication and session layer
> (`core/src/http/`, `core/src/auth/`), the browser-wallet signing runner (`frontend/src/features/execution/`,
> `frontend/src/features/wallet/`), user-facing settings (permissions, phonebook, model provider keys, advanced mode),
> and Autopay v2 (`core/src/autopay/`, `core/src/autopay/vault/AutopayVault.sol`). The Android client is out of scope
> for this report.
>
> **Rubric areas served:** Eligibility gate (who holds signing authority), User control & independence, User intent &
> signing permissions ("explain vs prepare vs sign"; ongoing permissions), Privacy (what the UI and logs reveal).

---

## 1. Motivation and Challenges

The PS asks that "users retain control over their Ethereum wallet and assets" and that the system "distinguishes
between explaining, preparing and signing an action". The user interface is where those promises become visible:

- the user must **see** what the model proposed, what will be signed and what was simulated;
- **only the user's wallet** may sign, and only after an explicit action in that wallet;
- a stuck, rejected or replaced transaction must never be silently retried;
- some users want recurring or small payments without a wallet popup each time — an *ongoing permission* — without
  giving our server their key.

| Challenge | Why it is hard |
|---|---|
| Identity | One person may own several wallets; a wallet address alone is not a login; a stolen session must not reach another account |
| Signing UX vs safety | Each wallet popup is friction; removing it usually means a server-held key (eligibility failure) |
| Honest status | Broadcast may succeed while the RPC times out; a wallet may replace (speed up) a transaction |
| Explaining to non-experts | Raw calldata and wei are meaningless to most users |
| Ongoing permissions | Recurring payments need a signer that is not the user, yet must not be able to exceed the user's limits |

---

## 2. Design Decisions

### 2.1 The three levels of action

| Level | What happens | Who can do it | Signing authority used |
|---|---|---|---|
| **Explain** | Answer questions, read balances, quote prices, analyse a contract | Agent via read-only MCP tools | None |
| **Prepare** | Build steps in the host queue → policy → simulation → reviewer → *ticket* with an approval card | Agent proposes; host code decides | None |
| **Sign** | The user's own wallet signs each step after the user clicks *Sign* in the card **and** confirms in the wallet popup | User only | User's wallet (keys never leave it) |

The model can never move from "prepare" to "sign": there is no MCP tool that signs or broadcasts, and the core's
server-side signing adapters refuse in production (`core/src/mcp/host_runtime.ts:504-505`). The single exception is
Autopay (§3.6), where the signer is a gas-only executor key whose only possible call is bounded by the user's own
on-chain contract.

### 2.2 Wallet connection: injected wallets only

`wagmi 3.7.11` with the `injected()` connector only (MetaMask, Rabby, any EIP-1193 extension). WalletConnect was not
added: it would route session metadata through a relay operated by a third party and adds a project-id dependency.
Hardware wallets work through extensions that expose them. Trade-off: no mobile-wallet QR flow.

### 2.3 Two-factor login: password + Sign-In with Ethereum (SIWE)

| Option | Problem |
|---|---|
| Wallet signature only | Anyone with the unlocked browser wallet controls the account, including policy edits |
| Password only | Does not prove wallet ownership; policy and transactions must be bound to a wallet |
| **Password (scrypt) + SIWE (EIP-4361)** | Proves both "knows the account secret" and "controls this wallet" |

Details: password check returns a login token valid 5 min; SIWE nonce valid 5 min, single use; 3 failed attempts lock
for 15 min; session is an opaque bearer token (default lifetime 12 h) bound to (user, wallet, chain). Policy changes
need a **fresh password re-check** (`POST /policy/unlock`, valid 5 min) even inside a valid session — so a hijacked
chat session cannot loosen limits.

### 2.4 One account, many wallets

`user_wallets` links several wallets to one account (a wallet can belong to only one account → `WALLET_TAKEN`).
Policies are per wallet plus account-wide across-wallet limits (report 05). Chat history is per user.

### 2.5 Ongoing permissions: why Autopay v2 is a user-owned vault

| Version | Design | Verdict |
|---|---|---|
| v1 | Server generated and stored a key that signed recurring payments from funds the user moved to it | **Rejected:** "the team holds a key with authority over user funds" — fails the eligibility gate |
| Considered | ERC-4337 session keys / ERC-7579 modules | Requires a smart account; most users have EOAs; more moving parts |
| Considered | ERC-20 `approve` to a spender contract | Covers tokens only; an unbounded or long-lived allowance is a classic drain vector |
| **v2 (current)** | **`AutopayVault` contract owned by the user's wallet.** The user deposits only what they want to auto-spend and sets *hard* on-chain limits. A local *executor* key (gas only) can call exactly one function, `executeAutopay`, which the contract bounds | **Chosen:** the worst case for a compromised executor is spending within the user's own on-chain limits to the user's own allowlist |

---

## 3. Architecture and Implementation

### 3.1 Pages and features (`frontend/src/`)

| Page / feature | Purpose |
|---|---|
| `ChatPage` | Conversation, attachments, clarification questions, approval cards, execution panel, Autopay toggle |
| `PermissionsPage` | Per-wallet and across-wallet limits, chains, operations (password unlock) |
| `PhonebookPage` | Contacts (resolved by the host, never shown to the model) and the blocklist |
| `SettingsPage` | Model provider presets and API keys (incl. local Ollama/vLLM), advanced mode |
| `ActivityPage` | History of tickets, steps, hashes and statuses |
| `features/autopay` | Vault setup, deposit/withdraw, hard and soft policy, pause/revoke, event log |
| `features/contracts` | Smart Contract Mode (report 07) |

Realtime updates use a WebSocket; the session token is sent in the first message (not in the URL); rate limit
30 messages / 10 s.

### 3.2 Clarification

When required information is missing or conflicting (unknown recipient, ambiguous token, unknown amount) the agent
calls the host clarification path instead of guessing; the UI renders it as a question card and the user's answer is
re-screened by the firewall before it reaches the model (reports 02/03). Contacts that cannot be resolved produce
`CONTACT_NEEDS_RESOLUTION` / `NAME_NEEDS_INPUT` rather than a guessed address (report 04).

### 3.3 The approval card — "what will be signed"

For every ticket the card shows:

- a **decoded "hero" line** ("Send 0.05 ETH to Alice (0x12…ab)", "Swap 10 USDC for ≥ 0.0031 WETH"), computed by host code
  from the transaction request, not from model text;
- `from`, `to`, value, chain, expiry of the ticket (15 min TTL);
- **simulation totals**: balance changes per asset and gas;
- **notices** from the simulator (e.g. `recipient_receives_less`, `unexpected_token_change`, `recipient_is_contract`);
- **excluded steps** with the reason (e.g. blocked recipient dropped by selective execution);
- the **intent hash** that binds the card to the simulated steps.

Advanced mode (per-user flag) additionally shows the trace: tool calls, the reviewer's verdict, policy and simulator
records. The reviewer verdict is not shown in normal mode.

### 3.4 The signing runner

Per step (`claim → preflight → authorize → sendTransaction → submit hash`):

1. **Claim** the step on the server (one active wallet request per chain+account).
2. **Preflight**: the connected wallet and chain must equal the ticket's `from` and `chainId`; otherwise the user is
   told to switch, nothing is sent.
3. **Authorize** → the server returns the exact `TransactionRequest`.
4. `sendTransaction` through wagmi → the wallet popup shows the real transaction; the user confirms or rejects.
5. The hash is reported; it is also kept in `localStorage` so a page reload can still report it.
6. The server verifies the mined transaction field by field (report 05 §3.7) and updates the card.

- Wallet rejection (EIP-1193 error 4001) → the step and its dependants are skipped; nothing is retried.
- If the wallet may have broadcast but no hash came back → `uncertain_broadcast`; **never auto-resent** (a resend could
  double-pay). The UI (commit `ded9dcc`) offers *Check wallet & chain*, *Release stale request* and *Report hash*.
- Speed-up/replacement in the wallet is followed by the verifier.

### 3.5 Post-transaction verification shown to the user

Final statuses `succeeded`, `partially_succeeded` (some steps confirmed, a later one failed/rejected), `failed`
(including `mismatch`: the wallet signed something different from what was approved), `rejected`, `expired`. The
Activity page keeps the hashes for independent checking on any block explorer.

### 3.6 Autopay v2

```
User wallet (owner) ──deploy/configure/deposit/withdraw/revoke──► AutopayVault (on chain, user-owned)
                                                                    ▲  hard policy enforced on every payment
Core (user's machine): request ─► firewall ─► agent ─► host queue ─► policy ─► simulation ─► reviewer ─► ticket
                       ticket (executionMode=autopay) ─► eligibility re-check (soft policy + eth_call on vault)
                       ─► executor key signs vault.executeAutopay(token, to, amount, ticketRef) ─► verify on chain
```

**Opt-in.** Autopay is off by default (`AUTOPAY_ENABLED=false`; the Docker compose turns it on). Per request the user
chooses the Autopay toggle in the chat; the core refuses if no active vault exists for the chain, if it is paused, or
if the connected wallet is not the vault owner (`chat.handlers.ts:92-102`). Autopay requests go through **the same**
firewall, queue, policy, simulation and reviewer pipeline as wallet requests; the only difference is who sends the final
transaction.

**Hard policy (on chain, `AutopayVault.sol:151-183`).** `executeAutopay` reverts unless: caller is the executor; vault
active; not expired; recipient on the owner's allowlist; amount > 0; token enabled; amount ≤ `maxPerTx`; per-recipient
cooldown (`minInterval`) elapsed; amount ≤ remaining `periodLimit` for the current period; sufficient vault balance.
Only plain ETH/ERC-20 transfers exist — no arbitrary call. Every admin function (`updatePolicy`, `setExecutor`,
`setActive`, `setExpiry`, `addRecipients`, `removeRecipients`, `setTokenLimits`, `disableToken`, `withdraw`,
`revoke`, `revokeAndWithdraw`) is `onlyOwner`, i.e. requires the user's wallet. Reentrancy is guarded.

**Soft policy (local, free to change).** Stored in the local DB; must be a **subset** of the hard policy (caps ≤ hard
caps, expiry ≤ hard expiry, cooldown ≥ hard cooldown, recipients ⊆ hard allowlist; `autopay.policy.ts`). If the owner
lowers the hard policy on chain, the soft policy is automatically clamped and the change audited. It lets the user
tighten or pause instantly without gas; it can never loosen.

**Executor key.** Generated locally, encrypted at rest with a master key from the OS keyring (or a file backend in
Docker), held only by the core HTTP process — the agent, LLM and MCP server never import the keystore
(`autopay.keystore.ts:1-7`). It holds only gas money. Before each step the eligibility is re-checked (the owner may
have changed rules) including an `eth_call` simulation of `executeAutopay` from the executor. The verifier maps the
ticket's request (vault → recipient) to the executor transaction so any difference is a `mismatch`.

**Revocation.** `revoke()` (deactivate + clear executor) or `revokeAndWithdraw(tokens)` from the owner wallet, at any
time, independent of our software.

---

## 4. Information Access and Authority

| Party | Can see | Can sign / authorise |
|---|---|---|
| User's wallet extension | The exact transaction to sign | **All** wallet transactions (the only signer of user funds) |
| Frontend (user's browser) | Real addresses/amounts of the user's own data, decoded cards | Nothing on its own; asks the wallet |
| Core HTTP server (user's machine) | All user data (it is the trusted host) | Creates tickets only after policy+simulation; cannot sign wallet txs; holds the Autopay executor key |
| Autopay executor key | — | Only `executeAutopay` on the user's own vault, within hard limits |
| LLM / agent | Placeholders, safe summaries | Nothing; cannot change policy, contacts, blocklist or Autopay settings |
| Our team | Nothing — no hosted service is required | Nothing |

---

## 5. Security Guarantees

**Eligibility gate.** No component holds the user's wallet key. Signing happens in the user's wallet extension after
an explicit confirmation. The software is self-hosted (Docker or manual), so the user runs all signing and permission
checks without a service operated by the team. The only server-side key (Autopay executor) has no authority beyond a
contract the user owns and configured; it is opt-in and revocable on chain.

**Deterministic properties.**
- The wallet is asked to sign only host-built requests bound by intent hash to the simulated steps.
- The mined transaction is compared with the approved one; differences are flagged and stop the ticket.
- Policy edits require password re-entry; no MCP tool can edit policy, phonebook, blocklist or Autopay.
- An Autopay payment cannot exceed the vault's on-chain limits, even if the core host is compromised.

**Depends on user judgement.** Reading the card and the wallet popup; choosing limits and Autopay allowlists.

---

## 6. Evaluation and Limitations

### 6.1 Evidence

| Evidence | Result |
|---|---|
| Autopay vault contract + flow integration tests (local Anvil) | 13 + 10 + 1 pass (part of 55/55, report 05) |
| Autopay unit tests | 11 pass |
| Frontend unit tests (`frontend/src/**/__tests__`) | ["INFO MISSING"] — not run for this report |
| Usability study with real users | ["INFO MISSING"] — none performed |

### 6.2 Limitations

| # | Limitation | Impact | Possible fix |
|---|---|---|---|
| U1 | Injected wallets only; no WalletConnect/mobile wallets | Desktop-browser users only | Add WalletConnect (accepting a relay) or a self-hosted relay |
| U2 | The frontend never calls logout; sessions live 12 h | Shared computer risk | Logout button + shorter idle timeout |
| U3 | `POST /auth/resume` (undocumented) restores a session without a new SIWE if the wallet is linked | Convenience over strictness | Require SIWE on resume, document it |
| U4 | No rate limit on auth routes beyond the 3-tries lockout per account | Credential stuffing across accounts | Global per-IP limiter |
| U5 | No CSP/HSTS/helmet headers; HTTP binds 127.0.0.1 behind nginx | Relies on local deployment | Add headers for any non-local deployment |
| U6 | Reviewer verdict and notices are only as useful as the user's attention | User judgement | Highlight risky notices, require extra click |
| U7 | Autopay supports only ETH/ERC-20 transfers, one vault per chain | No recurring contract calls | Extend vault with typed actions |
| U8 | Autopay executor needs gas funds and the core to be running | Payments stop when the machine is off | Accept, or use a user-run relayer |
| U9 | No user-facing redaction toggle for what is shown to the model | Less granular privacy control | Per-category sharing settings |
| U10 | Autopay tickets run without a per-payment click once the user chose Autopay for that request | Intended (ongoing permission); bounded by hard limits | — |
