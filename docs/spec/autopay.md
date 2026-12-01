# Autopay: server-held wallet, key hierarchy and executor

Verified against branch `single_agent_and_planner_agent` at `05869e8` (2026-12-01). Source: `core/src/autopay/*`, `core/src/http/routes/autopay.routes.ts`, wiring in `core/src/http/server.ts`, WebSocket arming in `core/src/http/ws/handlers/chat.handlers.ts`, migration 34 in `core/src/db/migrations/index.ts`.

## 1. Purpose & scope

Autopay is the **only** path in which the backend signs and broadcasts a transaction without a wallet-extension confirmation by the user for that transaction. A user funds a small, separate, server-generated EOA ("autopay wallet", one live wallet per user and chain), turns Autopay on with a passphrase, a budget, a per-transaction cap and a duration, and then opts in **per chat request**. Tickets that were prepared for an opted-in request are executed by `AutopayExecutor` inside the core HTTP process. Everything else (ordinary requests, the user's connected wallet) still requires the browser wallet to sign; the backend never holds the connected wallet's key.

The feature is off unless `AUTOPAY_ENABLED=true`. When off, `/autopay` returns `available: false` for status and 503 `AUTOPAY_DISABLED` for everything else, and `chat.send` with `executionMode: "autopay"` fails with 503.

| File | Lines | Role |
|---|---:|---|
| [autopay.crypto.ts](../../core/src/autopay/autopay.crypto.ts) | 427 | The only module that handles a plaintext private key: master-key providers, scrypt, HKDF, AES-256-GCM envelopes, session-token format |
| [autopay.keystore.ts](../../core/src/autopay/autopay.keystore.ts) | 240 | The only code that signs: create wallet, start session, mint/verify one-time MAC, `sendStep`, `sweep`, `exportPrivateKey` |
| [autopay.arming.ts](../../core/src/autopay/autopay.arming.ts) | 103 | In-memory holder of the raw session token (the "armed" signer) |
| [autopay.service.ts](../../core/src/autopay/autopay.service.ts) | 295 | User actions: enable, disable, status, results, reveal (export) challenge/confirm, withdraw; passphrase lockout; reveal rate limit |
| [autopay.executor.ts](../../core/src/autopay/autopay.executor.ts) | 327 | Background loop that claims and executes eligible tickets; budget reservation and settlement; restart recovery |
| [autopay.repository.ts](../../core/src/autopay/autopay.repository.ts) | 317 | SQL only; ciphertext in and out; append-only ledger; atomic `claimExecution` |
| [autopay.report.ts](../../core/src/autopay/autopay.report.ts) | 187 | Per-ticket owner report (attempted / simulated / actual / reason) |
| [autopay.reference-gate.ts](../../core/src/autopay/autopay.reference-gate.ts) | 39 | `selectAutopayWallet`, `withAutopayAccount`: forces the execution account to the autopay wallet for opted-in requests |
| [autopay/index.ts](../../core/src/autopay/index.ts) | 20 | Barrel; comment says only the core HTTP process may import it |
| [http/routes/autopay.routes.ts](../../core/src/http/routes/autopay.routes.ts) | 106 | `/autopay/*` REST routes, `user` actor only |

## 2. Where the private key lives and who can decrypt it

### 2.1 Key hierarchy (`autopay.crypto.ts:1-27`)

| Layer | What it is | Where it lives |
|---|---|---|
| Private key | secp256k1 key generated with viem `generatePrivateKey` in `AutopayKeystore.createWallet` (keystore:515) | Only as `AES-256-GCM(DEK)` ciphertext in `autopay_wallets.key_ciphertext` (app DB, itself SQLCipher-encrypted). Plaintext exists in a `Buffer` zeroed right after one use |
| DEK | random 32 bytes per wallet | Never stored plain. Stored twice, wrapped: `autopay_wallets.wrapped_dek` and `autopay_sessions.wrapped_dek` |
| KEK (master key) | 32 random bytes, 64 hex chars | OS credential store (`@napi-rs/keyring`, service `AUTOPAY_KEYRING_SERVICE` default `wallet-agent/autopay-kek/v1`, account `autopay-master-key`) **or** a 0600 secret file (`AUTOPAY_MASTER_KEY_FILE`, must not be group/other readable on non-Windows; never created by the app). Never in env, DB or logs. Auto-created in the keyring on first use (crypto:105-122) |
| Passphrase key (PDK) | `scrypt(passphrase NFKC, per-wallet salt)`, defaults N=2^17 r=8 p=1, accepted range N 2^15..2^20, p<=4 | Never stored; derived from the passphrase the user types |
| Wallet-row wrap key | `HKDF-SHA256(KEK ‖ PDK, wrapSalt, "autopay/wrap-passphrase/v2")` | Derived transiently |
| Session token | 32 random bytes shown to the user as `aps_<base64url>` (47 chars; pattern `^aps_[A-Za-z0-9_-]{43}$`) | **The server stores only `SHA-256("autopay/session-id/v1" ‖ raw)`** as `autopay_sessions.id`. The raw token is held in browser `sessionStorage` (`frontend/src/features/autopay/sessionId.ts`) and, while armed, in core process memory |
| Session-row wrap key | `HKDF-SHA256(KEK ‖ token, wrapSalt, "autopay/wrap-session/v2")` | Derived transiently |
| Execution MAC key | `HKDF(KEK ‖ token, salt = sessionId, "autopay/exec-mac/v2")` | Derived transiently |

Every ciphertext is bound by GCM additional data (`aad()`, crypto:179) to purpose, wallet id, user id, lowercase address and chain id (and session id for session wraps), so a blob copied to another row or user fails to open. `kekIdOf` (HMAC of a constant with the KEK, 16 hex) is stored per wallet so a wrong/rotated master key is detected as `KEK_MISMATCH` rather than a generic failure. `ENVELOPE_VERSION = 2`; anything else is `UNSUPPORTED_VERSION`.

### 2.2 Who can decrypt, and when

| Capability | Needs | Code |
|---|---|---|
| Sign an autopay transaction (`withKeyByToken`) | KEK **and** raw session token **and** a live (non-revoked, unexpired) session row **and** an `autopay_executions` row in `sending` whose stored MAC equals a freshly computed `HMAC(KEK ‖ token)` over `(sessionId, ticketId, intentHash, counter, chainId, from)` | keystore:555-596, crypto:336-356 |
| Export the private key (`withKeyByPassphrase`) | KEK **and** passphrase, plus a fresh user-wallet signature over a 2-minute challenge, plus <= `AUTOPAY_REVEALS_PER_HOUR` per hour | service:183-229 |
| Withdraw (sweep whole balance) | KEK **and** passphrase; destination must be one of the user's linked wallets (`user_wallets`); sessions are revoked first | service:232-252, keystore:609-620 |
| Start a session | KEK and passphrase (wraps the DEK under a new token) | keystore:533-542 |

Consequences, stated precisely:

- The database alone, the KEK alone, or both together cannot sign or export (crypto header comment; `withKeyByToken` needs the token, `withKeyByPassphrase` the passphrase).
- The MCP tool server and the agent processes do not import the keystore. They run as the same OS user as core, so they *can* read the OS keyring (the KEK and the DB encryption key) and open the app DB; `mcp/host_runtime.ts:28-29` imports only `selectAutopayWallet` and `autopayRepository` (ciphertext access). They never see the raw token or passphrase, so the KEK + DB they could reach is still not sufficient to sign.
- The LLM never receives the token: `chat.send` carries it in a separate payload field `autopaySessionId` next to `text` (chat.handlers.ts:69,85-88); only the hash-derived 64-hex `autopaySessionRef` flows to the MCP process and into stored simulation/ticket records (`mcp/host_context.ts:18`).
- The passphrase is never stored. It transits the core HTTP process in request bodies (`/autopay/enable`, `/reveal`, `/withdraw`) and is NFKC-normalised in scrypt. Minimum 12 chars, <= 256, >= 4 distinct characters (service:291).

### 2.3 What a compromised backend process could do

A compromise of the **core HTTP process** (code execution, debugger/heap dump, malicious dependency) is outside the cryptographic protection, because that process legitimately holds every ingredient at the right times:

1. It can call the keyring and read the KEK at any time (`master.getKey()` is called per operation and at startup, server.ts:189).
2. While a user is armed (a `chat.send` with the token happened within `AUTOPAY_ARM_TTL_MS`, default 15 min, extended on each message, capped at session expiry) the raw token sits in `AutopayArming.#armed` (arming:686) as a plain `Buffer`. With KEK + token + the DB rows it can decrypt the wallet key directly, bypassing `AutopayExecutor`, the ledger, `maxTxWei` and the budget (those are enforced in code, not by cryptography; `sendStep` re-checks `maxTxWei` but a malicious caller can use `withKeyByToken` or read memory instead). The signing key is then bounded only by the wallet's on-chain balance.
3. It sees the passphrase in plaintext whenever the user enables, exports or withdraws, and the full private key in the `/autopay/reveal` response; with the passphrase it can export the key without the token (but export also needs the KEK, which it has). The reveal route's wallet-signature challenge and rate limit are in-process checks and would be bypassed by a code-level compromise.
4. It can mint new sessions only with the passphrase; it cannot mint tokens for existing sessions (tokens are random, only the hash is stored).
5. It can read audit/results rows and forge new ones (`autopay_audit` and `autopay_ledger` are append-only via SQLite triggers, but triggers are enforced by the same connection the attacker controls).

A compromise limited to the **database file** (stolen backup) yields only ciphertext; and without the OS keyring DB key, the file is itself SQLCipher-encrypted. A compromise of **the model / prompt injection** cannot set `executionMode`, `autopaySessionRef` or the account (host-injected: reference-gate `withAutopayAccount`, `mcp/host_runtime.ts:248-254`), but a prompt-injected builder can still *propose* transactions in an opted-in request; those go through policy, simulation and the intent reviewer (see Known issues for the policy caveat) and then execute without a human click, bounded by `maxTxWei` (native value only), the native budget and the wallet balance.

## 3. Lifecycle

```
POST /autopay/enable {chainId, passphrase, budgetWei, maxTxWei, durationMs}
   first time: strongEnough(passphrase) -> createWallet (new key sealed under KEK+PDK) -> audit wallet_created
   startSession: verify passphrase by opening the wallet's wrapped DEK (PASSPHRASE_INVALID on wrong), new token, DEK re-wrapped under KEK+token
   insertSession (revokes any live session of this wallet with reason 'replaced'; one live session per wallet by unique index)
   response: { status, sessionId: "aps_..." }   <- the raw token; field is named sessionId; shown once, never stored server-side

WS chat.send { executionMode: "autopay", autopaySessionId: "aps_..." }
   AutopayArming.arm(userId, token): parse, hash -> session row must belong to this user, not revoked, not expired,
   wallet not archived and be the wallet's live session; chain must equal the connected session chain (AUTOPAY_CHAIN_MISMATCH)
   a bad token disarms whatever was held (guessing costs the user's window)
   -> host scope { executionMode: 'autopay', autopaySessionRef: sessionId }

builder/reviewer pipeline (host-side): reference gate forces account = autopay wallet and chainId = wallet chain for the
   simulate/propose calls (AUTOPAY_SESSION_INVALID if no live matching session); policy -> simulation -> review -> ticket
   published with final.autopay.sessionId (orchestrator.ts:132; reviewed-execution.ts:41 re-checks mode/session match)

AutopayExecutor.tick() every AUTOPAY_POLL_INTERVAL_MS (min 250, default 2000), one run per wallet (#busyWallets)
   candidates: awaiting_approval tickets with autopay.sessionId, wallet matching the account, no execution/result row yet (limit 20)
   refusalOf(): wallet archived / owner / chain / account type != eoa / account != wallet / not simulated / any request.from or chainId mismatch -> decline + ticket reject
   live session must equal ticket.autopaySessionRef (never switches session/wallet); armed token must exist and ticket.createdAt >= armedAt,
      else the ticket stays paused (no wallet prompt is opened)
   per request: value <= session.maxTxWei else decline; reservation = value + (gas*maxFeePerGas if fixed else AUTOPAY_GAS_RESERVE_WEI)
   claimExecution(): one SQLite transaction: no prior execution, session live, nonce_counter == expected (CAS), spent+total <= budget,
      counter++, reserve rows in ledger, insert autopay_executions(claimed, counter, auth_mac)
   per step sequentially: execution claimed/sent -> sending; execution.claimStep -> authorizeWallet (same claim/attempt-id path as the browser wallet, source 'AUTOPAY')
      -> keystore.sendStep (re-verifies execution row, session, MAC, from/chain, value cap; reads nonce 'pending', gas, fees BEFORE opening the key;
         signs EIP-1559; sendRawTransaction) -> submitStep(txHash, attemptId) -> poll verifyStep until confirmed/failed/timeout (AUTOPAY_STEP_TIMEOUT_MS, 300 s)
      -> receipt: settleStep charges value (0 if reverted) + gasUsed*effectiveGasPrice and replaces the reservation
   any failure: releaseClaim(walletRejected) so the ticket ends as if the wallet declined; unsent steps' reservations are released; report saved
   Restart: #recover() marks unfinished executions failed 'autopay_interrupted'; nothing is re-sent; held tokens are gone anyway

POST /autopay/disable   revokes sessions (reason user_disabled) and disarms
```

The browser wallet runner must not run an Autopay ticket; the backend does not itself forbid a user-authenticated `/execution` claim on an autopay ticket (see issues).

## 4. REST surface (`user` actor only; agent tokens are refused; responses `Cache-Control: no-store`)

| Route | Body / query | Result |
|---|---|---|
| `GET /autopay?chainId=` | | status incl. wallet address (to fund), budget/spent/remaining, maxTx, expiresAt, `available` |
| `POST /autopay/enable` | strict `{chainId, passphrase<=256, budgetWei, maxTxWei (decimal strings <=78 digits), durationMs}` | `{status, sessionId}`; checks 0<maxTx<=budget, <= `AUTOPAY_MAX_BUDGET_WEI`/`AUTOPAY_MAX_TX_WEI`, 60 s <= duration <= `AUTOPAY_MAX_SESSION_MS`; chain must be in `AUTH_CHAIN_IDS` and have an execution RPC |
| `POST /autopay/disable` | `{chainId}` | status |
| `GET /autopay/results?chainId=&limit=` (1-50, default 20) and `GET /autopay/results/:ticketId` | | `AutopayReport`s |
| `POST /autopay/reveal/challenge` | `{chainId}` | `{challengeId, message, expiresAt}` (2 min, in-memory map) |
| `POST /autopay/reveal` | `{challengeId, signature (0x hex), passphrase}` | `{address, privateKey}`; challenge is single-use; signer must equal the session wallet |
| `POST /autopay/withdraw` | `{chainId, passphrase, to?}` | `{txHash}`; `to` defaults to connected wallet and must be a linked wallet |

Error mapping (`autopay.routes.ts:33-46`): `chain_not_allowed` 403, `invalid_input`/`weak_passphrase` 400, `passphrase_invalid`/`challenge_invalid`/`signature_invalid` 401, `passphrase_locked`/`rate_limited` 429, `not_enabled`/`insufficient_balance` 409, `destination_not_owned` 403, `not_found` 404. Codes are returned upper-cased.

## 5. Data (migration 34 `autopay`)

| Table | Notes |
|---|---|
| `autopay_wallets` | ciphertext + public KDF params; unique live wallet per (user, chain); `address` unique lowercase |
| `autopay_sessions` | `id` = token hash; `wrapped_dek`, `nonce_counter`, `budget_wei`, `spent_wei`, `max_tx_wei`, `expires_at`, `revoked_at/reason`; unique live session per wallet |
| `autopay_executions` | per ticket: `counter`, `auth_mac`, status `claimed|sending|sent|succeeded|failed`; `UNIQUE(session_id, counter)` |
| `autopay_ledger` | append-only (UPDATE/DELETE trigger aborts); `reserve|settle|release`; `spent_wei` must equal the sum (`ledgerTotal`) |
| `autopay_results` | per-ticket `AutopayReport` JSON for the owner (host only, never given to the model) |
| `autopay_audit` | append-only trail: wallet_created, enable, disable, reveal outcomes, withdraw, execute outcomes; codes only |

## 6. Configuration (core `config/env.ts:143-168`)

| Env | Default | Meaning |
|---|---|---|
| `AUTOPAY_ENABLED` | `false` | master switch |
| `AUTOPAY_MASTER_KEY_BACKEND` | `os-keyring` | `os-keyring` or `file` |
| `AUTOPAY_MASTER_KEY_FILE` | unset | required when backend=file |
| `AUTOPAY_KEYRING_SERVICE` | `wallet-agent/autopay-kek/v1` | keyring service name |
| `AUTOPAY_ARM_TTL_MS` | 900000 (max 3600000) | how long the token stays armed after the last opted-in message |
| `AUTOPAY_MAX_PASSPHRASE_FAILURES` / `AUTOPAY_PASSPHRASE_LOCK_MS` | 5 / 900000 | per-user passphrase lockout |
| `AUTOPAY_MAX_SESSION_MS` | 86400000 (max 7 d) | longest session |
| `AUTOPAY_MAX_BUDGET_WEI` / `AUTOPAY_MAX_TX_WEI` | 0.1 ETH / 0.05 ETH | caps on user-chosen budget / per-tx value |
| `AUTOPAY_GAS_RESERVE_WEI` | 0.002 ETH | per-step gas reserve when the request fixes no gas/fees |
| `AUTOPAY_POLL_INTERVAL_MS` / `AUTOPAY_STEP_TIMEOUT_MS` | 2000 (min 250) / 300000 | executor loop and per-step wait |
| `AUTOPAY_REVEALS_PER_HOUR` | 3 (max 10) | key export rate |

Startup: when enabled, `master.getKey()` is called once so a missing credential store fails at boot (server.ts:189). The per-user **policy** has an `autopay` field that is forced to `{enabled:false, maximumTransactionAmount:'0'}` on every policy save ("paused until the permission flow is implemented", `policy.service.ts:89`); it is unrelated to the `AUTOPAY_*` feature above.

## 7. Trust boundary: enforced in code outside the LLM

- Execution mode, session reference, wallet account and chain are host-set (`ChatHost`, `withAutopayAccount`, MCP host identity); the model cannot supply them (`reference-gate` overrides `account` and `chainId`).
- Opt-in is per request: a token must accompany that `chat.send`; an enabled session alone executes nothing. Tickets older than the arming time are never executed (`tokenFor(... ticketCreatedAt)`).
- Executor refuses owner/chain/account/type/simulation mismatches, enforces `maxTxWei`, budget (value + gas, reserved atomically with CAS on a nonce counter), session expiry/revocation, one claim per ticket, sequential steps with on-chain verification before the next, and never resends after restart.
- Budget and per-tx cap are **native-value only** (see issues). Policy checks (limits, blocked recipients, simulation) still run before ticket publication.

## 8. Known issues / limitations / pending work

1. **Per-wallet policy and blocked-recipient list do not apply to the autopay wallet by default.** `policy-engine.adapter.ts:84-92` loads the policy by `intent.account.address`; for Autopay that is the autopay wallet address, whose policy row never exists and cannot be created by the UI (`policy.controller.ts` always uses `session.address`), so `?? unrestricted` (empty limits, `supportedOperations: []`) applies: native and `erc20_transfer` steps pass with no per-wallet limits, while `contract_call` steps are denied (`pre-policy.ts:27-31` requires `contract_call` in `supportedOperations`), so Autopay effectively supports plain transfers only unless a policy row exists for that address; the blocked list is also keyed by that address (`:120`, `phonebook_blocked.wallet_id` = connected wallet). Across-wallet limits and history-based checks need separate verification. The only hard bounds are `maxTxWei`, the native budget and the funded balance.
2. **Budget/`maxTxWei` count only native value + gas.** ERC-20 transfers carry `value=0` (`executor:407-414`), so an opted-in request can move the autopay wallet's entire token balance without touching the budget.
3. **Raw token and (during actions) passphrase are in process memory**; a compromised core process defeats the hierarchy (section 2.3). The arming map holds the token for up to 15 min after each opted-in message.
4. **Token travels in a WebSocket JSON message and lives in `sessionStorage`** (`features/autopay/sessionId.ts`), readable by any script on the origin. The enable response names the secret `sessionId`, easily confused with the DB session id (the hash).
5. **Passphrase lockout, reveal rate limit, reveal challenges are in-memory** (`service.ts:77-79`): reset on restart. Lockout is per user, not per IP.
6. **No server-side exclusion of a user-wallet claim on an autopay ticket**: `execution.service` does not reference `executionMode`; only the frontend keeps Autopay tickets out of the wallet runner. A concurrent claimant is arbitrated by the step-claim mechanism.
7. **A failed signing step ends the whole ticket** (`releaseClaim walletRejected`), including independent later steps; unlike the wallet runner there is no per-item skip continuation.
8. **Pending work already acknowledged in code:** policy `autopay` permission flow is paused (`policy.service.ts:89`); no multi-process executor (`#busyWallets` and `#ticking` are per process); no key rotation tool (KEK change gives `KEK_MISMATCH`, wallets must be withdrawn first); `archived_at` is read but nothing sets it.
9. **Logging:** executor/service log only codes (`codeOf`) and ticket ids; pino redacts `privateKey, secret, authMac, signature, wrappedDek, passphrase, autopaySessionId, sessionToken` at top level and one wildcard level only (`logger.ts:9-40`); deeper nesting is not redacted.
10. Verified-hash recovery and `reason` strings in reports are shown to the owner; reports include addresses and amounts (host only).
