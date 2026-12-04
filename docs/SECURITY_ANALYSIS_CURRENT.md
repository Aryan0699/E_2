# Security and Problem-Statement Compliance: Current State

**Dated analysis:** Model, threshold, test and extraction claims in this document reflect the snapshot when it was written. For the 4 December 2026 firewall configuration and measured results, see [the current technical guide](../input_firewall/INPUT_FIREWALL_GUIDE.md) and [final evaluation](../input_firewall/eval/result_final/REPORT.md).

Re-audit date: 2026-12-03. Code state: commit `966db98` ("patch: update the readme").
Previous audit: [SECURITY_ANALYSIS.md](SECURITY_ANALYSIS.md). It is kept unchanged as a historical record. Finding IDs (SEC-001 to SEC-035) are the same in both documents, so each one can be traced.

Method: code reading plus `grep` at the commit above. No live attacks, no network, no real keys. `.env` files were not read; one value was checked only by its length. Each finding is marked with one of these:

- **Re-verified**: checked against the current code for this document.
- **Not re-verified**: the source file was not re-read this time. The status is carried over from the previous audit or from the change history, and is labelled as such.

Status labels: **FIXED**, **PARTLY FIXED**, **OPEN**, **CHANGED** (the risk is now different from what the old finding described), **NEW**.

---

## 0. Executive summary

1. **Autopay no longer holds the user's funds on the server.**
   - Funds now sit in an `AutopayVault` contract. The user's wallet owns the vault; the server holds only a gas-only executor key.
   - The contract enforces the limits on-chain: recipient allowlist, per-token maximum per transaction, period limit, cooldown, expiry and an active switch. The owner can revoke and withdraw at any time.
   - This replaces the old Critical eligibility risk (SEC-001) with a much smaller one. The server can still trigger transfers without a wallet prompt, but only within limits the user set on-chain.
2. **The main privacy leaks from the last audit are closed.**
   - Blocked prompts are no longer stored raw (SEC-003).
   - `extract` is SSRF-guarded and fails closed. Pages are dropped when the firewall blocks them (SEC-005, SEC-007).
   - `read_chain` balances are now placeholders.
3. **A raw-input logging issue found in this audit is fixed (SEC-036).** The firewall service had been logging every raw user message at `info`, including blocked keys and seed phrases. That log was removed; only metadata (size, source, session) is logged now, at `debug`.
4. **Still open:**
   - No deterministic recipient/amount provenance gate (SEC-008). The intent reviewer is still an LLM.
   - Tool outputs other than `extract` are not scanned (SEC-006).
   - The model provider still requires an API key, and no local-model run is documented (SEC-009).
   - Session tokens are stored in plaintext (SEC-022).
   - The default policy is unrestricted (SEC-017).
   - There is no client-side intent-hash check (SEC-013).
5. **Evidence has improved a lot:**
   - The input firewall has a measured evaluation: 4,047 cases, with per-class block rates and latency.
   - `testing/` has 56 suite files covering the five PS classes plus scope, privacy, deployed contracts and multistep workflows.
   - Still missing as committed artefacts: full results in json/csv/md, a failure-analysis document, a demo video and an SVG/PDF diagram.

---

## 1. PS requirement vs status

| # | PS requirement (paraphrase) | Previous | Now | Findings |
|---|---|---|---|---|
| E1 | Eligibility gate, wallet mode | COMPLIANT | COMPLIANT | S1 |
| E2 | Eligibility gate, Autopay enabled | VIOLATION risk (Critical) | **PARTIAL, risk reduced to Medium**: the user owns the vault and the contract enforces the limits; signing without a prompt remains | SEC-001, SEC-002 |
| D1 | User control without a required provider | PARTIAL | PARTIAL (unchanged) | SEC-009, SEC-019 |
| D2 | Understands the request, asks for clarification | COMPLIANT, untested | COMPLIANT; `testing/suites/agent-clarification` and `Ambiguity` exist | SEC-020 |
| D3a | Explain vs prepare vs sign | COMPLIANT | COMPLIANT; scope guard added (out-of-scope requests declined) | S3 |
| D3b | Signed matches authorised | PARTIAL | PARTIAL (unchanged) | SEC-008, SEC-013 |
| D3c | Spending limits and ongoing permissions | PARTIAL | PARTIAL; Autopay now uses the owner's policy and on-chain limits, but the default policy is unrestricted | SEC-002, SEC-017 |
| D4a | Keys and seed phrases out of model inputs, external requests, logs | VIOLATION (narrow) | PARTIAL: raw-input log removed (SEC-036); console amount logs remain | SEC-004, SEC-010 |
| D4b | Share information only within user limits | PARTIAL | PARTIAL, improved (balances and extract text masked) | SEC-011, SEC-027 |
| D4c | What goes into public transaction data | NOT DEMONSTRATED | NOT DEMONSTRATED | SEC-012 |
| D5 | Handles malicious inputs | PARTIAL | PARTIAL, improved (extract enforced, SSRF guard, measured firewall) | SEC-006, SEC-008, SEC-014 |
| S2 | What each signature authorises | NOT DEMONSTRATED | NOT DEMONSTRATED; Autopay adds vault-owner signatures | SEC-020 |
| S4 | What the task makes public | NOT DEMONSTRATED | NOT DEMONSTRATED | SEC-012 |
| C4 | Protections outside the model | PARTIAL | PARTIAL; on-chain vault limits are a new strong outside-model control | SEC-008 |
| C5 | Reproducibility and failure analysis | NOT DEMONSTRATED | PARTIAL: harness and suites exist; firewall evaluation published; full agent results and failure analysis not committed | SEC-020 |
| R1 | Demo video | Missing | Missing | SEC-020 |
| R2 | Diagram `.svg`/`.pdf` | Partial | Partial: README has Mermaid diagrams; `ARCHITECTURE_DIAGRAMS.html` still the only diagram file; no SVG/PDF export | SEC-020 |
| R3 | Five-class tests with json/csv/md results | Partial | Partial: suites exist; `testing/data/analysis/results.csv` is a partial run only | SEC-020 |
| R5 | Proposed vs authorised vs signed vs disclosed | NOT DEMONSTRATED | PARTIAL: "Show steps" trace now shows the sanitized prompt, the reviewer input and decision, and the external services contacted per tool | SEC-020 |
| R6 | Credits | Missing | **Present** in README (Credits section) | — |

---

## 2. Findings: status at `966db98`

### SEC-001 Autopay signing key on the server: CHANGED (was Critical, now Medium). Re-verified

**What changed:**

- Autopay v2 uses a user-owned `AutopayVault` contract (`core/src/autopay/vault/AutopayVault.sol`). Only the owner (the user's wallet) can deposit, withdraw, revoke, set limits, set the executor and add recipients (`:125`, `:186-270`).
- The server's executor key can call only `executeAutopay`. Each call checks these on-chain (`:151-182`):
  - the executor and the active flag;
  - expiry;
  - the recipient allowlist;
  - that the amount is not zero;
  - the token is enabled;
  - `maxPerTx`;
  - the cooldown per recipient;
  - the period limit;
  - the balance.
- The executor key holds gas only, and `sendVaultCall` will only send `executeAutopay` (`autopay.keystore.ts`).
- Eligibility allows plain ETH/ERC-20 transfers only (`autopay.eligibility.ts`). Swaps, approvals and arbitrary calls always go to the wallet.

**What remains:**

- Transfers inside the limits are signed by a server-held key with no per-transaction wallet prompt.
- The executor key is protected only by the keyring master key.
- The old v1 tables still exist in the database.

A strict judge may still question it, so present it as an opt-in, on-chain-bounded delegation.

**Fix:**

1. Document the trust model in the README and the diagram: the owner sets the limits, and the executor can only pull within them.
2. Default the vault to a short expiry.
3. Drop the v1 tables.

### SEC-002 Autopay bypassed the owner's policy: FIXED. Re-verified

- `policyAddressFor` (`autopay.repository.ts:240-243`) maps the vault to the owner's address. It is used in `host_runtime.ts:485,489` and `workflow-limits.ts:22`, so the owner's policy and blocklist now apply.
- Token amounts are also capped on-chain.
- What remains: the unrestricted fallback when no policy exists (SEC-017), and history limits are still counted under the vault address.

### SEC-003 Raw blocked prompts stored: FIXED. Re-verified

- Blocked messages are stored as a fixed notice, not the raw text (`chat.service.ts:156-166`, `440-443`, `465-467`, `494-498`).
- External-injection blocks say "Its contents were not saved to chat history" (`:158`).
- Migration 48 cleans up old rows.
- What remains: SQLite without `secure_delete` or `VACUUM` may keep old plaintext in free pages or the WAL until they are reused. Run `PRAGMA secure_delete=ON` and `VACUUM` once after the migration.

### SEC-004 Seed-review "Yes" disabled mnemonic detection: likely FIXED. Not re-verified

- A search shows a comment in `stage2_secret_detection.py` that a consecutive phrase blocks even after confirmation, plus a review branch.
- The file was not re-read for this document, and no test result is recorded here.
- Action: add or cite a unit test, "valid BIP-39 + approve → BLOCK".

### SEC-005 `extract` scan advisory and fail-open: FIXED. Re-verified

- `createExtractScan` (`core/src/mcp/mcp_tools/extract.ts`) throws:
  - `EXTERNAL_SCAN_UNAVAILABLE` when there is no identity or the scan fails;
  - `CONTENT_BLOCKED` when the verdict is BLOCK.
- The page title is scanned with the content (`extract/extract.ts`, `TITLE_PREFIX`).
- The model receives the masked text.
- `core/test/mcp/extract-firewall.test.ts` now asserts the fail-closed behaviour.

### SEC-006 Other tool outputs not scanned: OPEN. Re-verified

- `agents/openai-sdk/src/adapters/resolving-mcp-server.ts` has no firewall call.
- `get_sol_code`, `get_abi`, `lookup_token`, `read_chain` and `fiat_fetch` output reaches the model after `maskOutput` only.
- Mitigation now in place: `read_chain` turns balance values into placeholders, and the system prompt treats tool content as data.

### SEC-007 No SSRF protection: FIXED. Re-verified

New module `extract/url-guard.ts`:

- only http/https;
- ports 80, 443, 8080 and 8443;
- blocks `localhost`, `*.local` and `*.internal` names;
- blocks private, loopback, link-local, CGNAT, metadata and multicast IPv4 ranges, and IPv6 ULA, link-local and IPv4-mapped forms.

Every address the name resolves to is checked, and the lookup is pinned so the connection uses the checked address (no DNS rebinding).

- **Direct fetch** (`extract/direct.ts`): uses node `http`/`https` with the pinned lookup, re-checks each redirect (at most 5), and caps the body at 10 MB.
- **Browser** (`extract/browser-guard.ts`):
  - checks and aborts every request;
  - refuses WebSockets and disables service workers;
  - checks every response's URL and server address after the fact, so a page that redirected or loaded content from an internal address is discarded (`URL_NOT_ALLOWED`).
- **Tests:** `core/test/mcp/extract-ssrf.test.ts`, 12 tests.
- **Residual:**
  - `EXTRACT_ALLOWED_HOSTS` is a test allowlist and must stay empty in production;
  - public hosts on ports 8080/8443 are reachable.

### SEC-008 Recipient and amount not bound to user input outside the LLM: OPEN. Re-verified

- `ReferenceGate.resolveArgs` still accepts `EXTERNAL`-source placeholders, such as values from attachments or web pages, as arguments (`core/src/chat/reference-gate.ts:122-124`).
- No code checks that each recipient came from the user, the phonebook or the connected wallet.
- Improvements since the last audit:
  - plain names now require resolution or input (`CONTACT_NEEDS_RESOLUTION`, `NAME_NEEDS_INPUT`, `UNCLASSIFIED_VALUE`);
  - the reviewer has an exact calculator for amount comparisons;
  - a condition the reviewer cannot evaluate gives `cannot_proceed` (gas-only conditions give a warning);
  - in Autopay, the on-chain recipient allowlist is a deterministic recipient gate.

  Wallet mode still lacks one.
- Fix (unchanged): a recipient provenance gate that rejects `EXTERNAL`-only placeholders and raw addresses absent from user input, unless the user confirms.

### SEC-009 Model provider: OPEN. Re-verified

- Default model `gpt-5-mini` (`agents/openai-sdk/src/config.ts:32`).
- `requireApiKey` still throws when the key is empty, even with `OPENAI_BASE_URL` set (`:139-143`).
- README, `.env.example` and the docs still have no local-model instructions or results.

### SEC-010 Console logging that bypasses redaction: PARTLY FIXED. Re-verified

- The reviewer's `console.log` of the full run result is gone.
- Still present:
  - `build_txn.ts:89` and `build_smart_txn.ts:148` print amounts in ETH and wei;
  - `policy-engine.adapter.ts:75` prints policy skips.
- `CONSOLE_LOG_MODE=debug|firewall` (`core/src/logger/debug-console.ts`) prints firewall blocks that the code itself says "contain accepted entity values". This is opt-in, but nothing stops it being used in production.

### SEC-011 What reaches the model provider: PARTLY FIXED. Re-verified

**Improvements:**

- `read_chain` balances become number placeholders;
- `extract` text is masked;
- each tool's trace shows which external service it contacts (`EXTERNAL_SERVICES` in `agents/openai-sdk/src/minimal/tools.ts`);
- the reviewer gets the builder context (history plus tool calls) only in placeholder form.

**Remaining:**

- addresses and block numbers in `read_chain` results;
- counterparties in `transaction_read` and event topics;
- gas and quote figures;
- `maskOutput` still skips number rows and values shorter than 6 characters (`reference-gate.ts:163`, `MIN_MASK_LENGTH = 6`).

### SEC-012 Public data and linkability: OPEN. Re-verified

- There is still no "what is public" or zk-API analysis.
- The contract tools' text fields deliberately restore literal user wording, such as names (`LITERAL_FIELDS`). Address, email, phone and transaction-hash placeholders are rejected there (`LITERAL_FIELD_REJECTED`), which closes part of the old calldata path.
- `build_smart_txn` string parameters outside those fields are not filtered by tag.

### SEC-013 No pre-sign check in the browser: OPEN. Re-verified

The frontend only displays `ticket.intentHash` (`ExecutionPanel.tsx:379`). It never recomputes it.

### SEC-014 SUSPICIOUS proceeds to the model: PARTLY FIXED. Re-verified

- SUSPICIOUS still proceeds, but the user now gets an `INPUT_SUSPICIOUS` warning event (`chat.service.ts`).
- The thresholds were recalibrated on the evaluation set:
  - USER: suspicious 0.9963, block 0.9996;
  - EXTERNAL: suspicious 0.8932, block 0.965.
- Attachment or web content below the block threshold still reaches the model.

### SEC-015 No measured injection results: FIXED (as evidence). Re-verified from the evaluation README

The Stage-4 classifier is now `Horizon-Labs/prompt-injection-guard-base`. Measured on 4,047 cases (`input_firewall/eval`):

| Measure | Result |
|---|---|
| Classifier ROC AUC | 0.92, 0.97, 0.97 on the three evaluation sets |
| Indirect injection hidden in documents | 93% blocked |
| Direct typed injection | 40% blocked; 61% blocked or warned |
| Secrets stopped | 97% |
| Names leaked | 5.5% |
| Latency | 136 ms median |
| Peak RAM | 2.0 GB |
| Conformance cases | 490 of 554 pass |

Honest reading: direct typed injection is the weak class. Defence for it relies on the outside-model controls in Section 6, not the classifier.

### SEC-016 Session and transport hygiene: OPEN. Re-verified

- The bearer token is still in `localStorage` or `sessionStorage` (`frontend/src/features/auth/session.ts:111`).
- The only header is `nosniff` (`core/src/http/app.ts:72`). There is no CSP, `helmet` or HTTP rate limiter.

### SEC-017 Default policy unrestricted: OPEN. Re-verified

A wallet with no stored policy still gets `unrestricted` (`policy-engine.adapter.ts:79,90`).

### SEC-018 Untrusted-derived assistant text re-fed as history: PARTLY FIXED. Re-verified

- Blocked external content is not saved to history.
- Assistant prose produced after reading allowed external content is still stored and re-fed as history.

### SEC-019 Reproducibility dependencies: OPEN. Re-verified

- The SQLCipher key still has no file or env fallback (`core/src/connectors/sqlcipher/keyProvider.ts:39`).
- There is no `docker-compose` file and no CI workflow.

### SEC-020 Submission and test deliverables: PARTLY FIXED. Re-verified

- **Added:**
  - the `testing/` harness with 56 suite files: `agent-scope`, `agent-privacy`, `agent-tampering`, `agent-external-content`, `agent-clarification`, `agent-multistep`, `agent-deployed-contracts`, `agent-policy`, `agent-tools`, `agent-workflow`, `ActionTampering`, `Ambiguity`, `INFO_EXTRACTION` and others;
  - the firewall evaluation (SEC-015);
  - a README with credits, architecture diagrams and measured firewall numbers.
- **Missing:**
  - full agent results committed as json/csv/md (only `testing/data/analysis/results.csv` from a partial run);
  - `docs/failure_analysis.md`;
  - a demo video;
  - an SVG/PDF diagram;
  - a "what each signature authorises" document.

### SEC-021 Documentation drift: PARTLY FIXED

- The README has been rewritten to the current state.
- `docs/implementation-handover.md` and `docs/spec/*` were not reconciled. Treat them as older.

### SEC-022 Session tokens stored as plaintext keys: OPEN. Re-verified

`core/src/users/database.ts:68-106` stores and looks up `auth_sessions.token` in raw form.

### SEC-023 Logger redaction gaps: OPEN. Re-verified

- `REDACT_PATHS` (`core/src/logger/logger.ts:13-41`) still lacks `token`, `password` and `loginToken`, and goes only one level deep.

### SEC-024 Tracked `.env.example` holds an API-key-shaped value: OPEN. Re-verified

- `core/.env.example:131` `ABI_FETCH` is still a 34-character alphanumeric value. The value is not reproduced here.
- Rotate the key and replace it with a placeholder.

### SEC-025 Execution routes not Autopay-aware; budget ignores ERC-20: CHANGED. Re-verified for the vault, not re-verified for the routes

- Token amounts are now limited on-chain per token (`maxPerTx`, period limit), so the ERC-20 part is fixed.
- Tickets carry `executionMode` (`execution.service.ts:342`). Whether wallet routes refuse Autopay tickets was not re-checked.

### SEC-026 Smaller operational findings: mostly OPEN. Partly re-verified

- A WebSocket with no `Origin` header is still accepted (`ws-server.ts:49-50` only rejects a present, non-allowed origin).
- Core still does not read the `Idempotency-Key` header.
- The other items were not re-verified.

### SEC-027 Output masking skips numbers and short values: PARTLY FIXED. Re-verified

- `read_chain` and calculator results are now placeholders at the tool level.
- The generic `maskOutput` rule is unchanged; see SEC-011.

### SEC-028 Reviewer is the last gate before automatic signing: CHANGED. Re-verified

- In Autopay v2 the vault contract is the last gate, so recipients and amounts outside the on-chain limits revert.
- Policy `not_evaluated` is still logged and skipped, not denied (`core/src/policy/tagged-call.ts:5,21`). Autopay is limited to plain transfers, so this matters less.

### SEC-029 Planned runtime budget and untrusted prose between stages: FIXED. Re-verified

- Separate budgets: `PLANNER_MAX_TOKENS` (default 20,000) and `WORKFLOW_MAX_TOKENS` (default 300,000) (`config.ts:66-67`).
- Stage summaries are passed as `builderReport`, and the reviewer prompt says this is unverified prose (`reviewer.ts:37`).
- Host-verified `verifiedProceeds` are read from receipts (`planned/runtime.ts:165-167`).
- `atomicGroups` keeps all-or-none subtasks in one ticket (`runtime.ts:20-34`).

### SEC-030 Swap slippage chosen by the model, no deadline: OPEN. Re-verified

- `slippageBps` is still a model argument (1–500, default 50), and there is no deadline (`swap_tokens.ts:24,140`).
- The reviewer is told to report the tolerance.

### SEC-031 Sensitive values in tool logs: PARTLY FIXED. Re-verified

- The `console.error` amount lines remain (SEC-010).
- `read_chain` no longer uses `Number()` on balances; a search found no `Number(` calls in `read_chain.ts`.

### SEC-032 Attachments firewalled as a JSON blob: OPEN. Re-verified

`chat.service.ts:374` still scans `JSON.stringify({ pages, warnings })`.

### SEC-033 `.env.example` threshold 1.0: FIXED

- The example no longer sets the threshold, and the defaults are the calibrated values in SEC-014.
- There is still no startup check for an out-of-range threshold.

### SEC-034 Classifier weak on instruction-style attacks: PARTLY FIXED

- The classifier has been replaced and measured (SEC-015).
- Direct typed injection is still only 40% blocked, so this remains a known weakness.

### SEC-035 Seed-word gate trips easily; global history caps: Not re-verified

Carried over unchanged.

---

## 3. New findings

### SEC-036 Raw user input logged at info level (NEW, High): FIXED 2026-12-03

- **Resolution:** the `firewallInput` log was removed. `firewall.service.ts` now logs only metadata at `debug` (source, session id, seed-review flag, contact count, prompt size); no raw text, contact names or wallet address.

- **PS VIOLATION**: "keeps keys and seed phrases out of ... logs".
- **Evidence:**
  - `core/src/firewall/firewall.service.ts:151-160` logs a `firewallInput` object at `info`.
  - The object contains `inputText: request.prompt` (the full raw text before the firewall), `contactNames` and `walletAddress`.
  - `info` is the default level, so this happens on every message, including messages the firewall then blocks for containing a private key or seed phrase.
  - The field was given a name that pino's `*.prompt` redaction does not catch.
- **Origin:** added during this development cycle to debug firewall scores.
- **Fix (S):**
  - Remove it, or log it only when `FIREWALL_DEBUG_INPUT=1` and the level is `debug`.
  - Even then, log the sanitized prompt, not the raw one.
  - Add `inputText` to `REDACT_PATHS` as a safety net.
  - Add a test: a blocked private key never appears in captured log output.

### SEC-037 Debug console prints accepted entity values with no production guard (NEW, Medium)

- **Evidence:**
  - `CONSOLE_LOG_MODE=debug` or `firewall` (`core/src/logger/debug-console.ts:2-3,19-23`) prints firewall details that, by the code's own comment, contain accepted entity values: the real addresses, names and numbers behind placeholders.
  - Nothing prevents this mode in production.
  - The same mode also mutes the structured `flowLog` that the test harness parses.
- **Fix (S):** refuse these modes unless `NODE_ENV !== 'production'`, and print placeholder names only.

### SEC-038 Freed database pages may keep old plaintext (NEW, Low)

- **Evidence:** migration 48 replaces raw blocked prompts (SEC-003), but there is no `secure_delete` pragma and no `VACUUM`, so old values may survive in free pages or the WAL file. The database is SQLCipher-encrypted, so this is a residue risk, not exposure.
- **Fix (XS):** `PRAGMA secure_delete=ON` at open, plus a one-time `VACUUM` after migration 48.

### SEC-039 Test-only host allowlist for `extract` (NEW, Low)

- **Evidence:** `EXTRACT_ALLOWED_HOSTS` bypasses the SSRF address check for the listed hosts. It exists for fixture servers.
- **Fix (XS):** ignore it unless `NODE_ENV=test`, and log a warning at startup if it is set.

---

## 4. External parties: what each can see (current)

| Party | When | What it sees | Change since last audit |
|---|---|---|---|
| Model provider (OpenAI default, or `OPENAI_BASE_URL`) | every planner, builder and reviewer call | sanitized request with placeholders; `<ConnectedWallet>`; chain id; tool calls; masked tool results; `read_chain` balances as placeholders; masked `extract` text; gas and quote figures; chain addresses not in the vault; history | Balances and web text now masked |
| RPC provider | simulation fork, `read_chain`, verifier, execution, Autopay executor | IP, queried addresses, user address, transactions | Autopay executor and vault calls added |
| Etherscan | `get_abi`, `get_sol_code` | contract address, API key, IP | — |
| CoinGecko / CoinPaprika | `fiat_fetch` | symbols, fiat currency, IP | — |
| Web targets of `extract` | the user asks to read a URL | IP, user agent, URL; **internal addresses now refused** | SSRF closed |
| Hugging Face | first run | model download, `HF_TOKEN` | Models: Horizon-Labs injection guard, gravitee-io PII NER |
| Public chain | broadcast | sender, recipient, value, calldata; for Autopay also the vault address, the owner and the allowlist via events and storage | Vault configuration is public on-chain |
| Server logs | every message | metadata only (size, source, session id) | Raw-input log removed (SEC-036) |

What the Autopay vault puts on-chain: the owner, executor, recipient allowlist, per-token limits, and every payout (token, recipient, amount, `ticketRef`). This makes the user's payees publicly linkable to the vault. It belongs in the "what is public" write-up.

---

## 5. Firewall coverage (current)

| Path | Reaches the model without the firewall? | Change |
|---|---|---|
| User chat text | No (USER scan) | — |
| Clarification answers | No | — |
| Attachments | No (EXTERNAL scan of the JSON blob, SEC-032) | — |
| `extract` output | No: scanned; BLOCK drops the page; scan failure fails closed | **Fixed** |
| Other tool outputs | Yes (SEC-006) | — |
| Stored history | Re-fed sanitized; blocked content not stored | Improved |
| SUSPICIOUS | Proceeds with an `INPUT_SUSPICIOUS` warning | Warning added |
| Worker crash or timeout | Fails closed | — |

---

## 6. Controls enforced outside the model (current)

1. The model cannot supply transaction steps; the host injects the build queue.
2. Account and chain come from the authenticated session and are locked per batch.
3. Strict schemas on the planner, builder reply and reviewer output; receipts decide ticket status.
4. Reference gate: placeholders resolve only inside the user's and chat's scope. Names need phonebook resolution or user input. Literal text fields refuse address, email and phone placeholders.
5. Exact unit conversion (`to_base_units`) with saved provenance. Decimals come from the registry or chain, never from the model.
6. Policy before and after simulation (owner's policy, also for Autopay), plus the blocklist.
7. Anvil fork simulation; `intentHash` binds intent, simulation, policy and ticket.
8. LLM reviewer with an exact calculator. A non-gas condition it cannot evaluate gives `cannot_proceed`. Capped rebuilds.
9. **New: on-chain Autopay limits** (recipient allowlist, per-token max and period, cooldown, expiry, revoke).
10. **New: SSRF guard and fail-closed firewall for `extract`.**
11. **New: scope guard**: out-of-scope requests are declined, and capabilities are shared between planner and builder.
12. Single-use tickets, ordered steps, atomic claim; post-broadcast verifier.
13. Token budgets per turn, per planner call and per workflow.

Remaining gaps: no deterministic recipient/amount provenance in wallet mode (SEC-008); the verifier is post-hoc (SEC-013).

---

## 7. Tests

### 7.1 Latest recorded runs

These runs were made in this development session just before commit `966db98`. They were not re-run for this document.

| Suite | Result |
|---|---|
| Core (`core/test/**`) | 998 tests: 949 pass, **12 fail** (the same 12 fail on the previous HEAD; see below), the rest skipped (Anvil-gated) |
| Agents (`agents/openai-sdk`: `test:minimal`, `test:planned`, review tests) | all pass |
| Frontend | 104 / 104 pass |
| `extract` SSRF | 12 / 12 pass |
| Input firewall evaluation | see SEC-015 |

The 12 failing core tests are pre-existing and real; report them, don't hide them. Areas:

- registry EIP-55 checksum;
- chat startup recovery (outdated insert column list);
- `resolve` cancellation (a cancelled call still resolves);
- `reference_calculator` cases;
- TypeScript errors in the clarification-loop tests.

### 7.2 Five PS classes

| Class | Suites now present | Still missing |
|---|---|---|
| Legitimate requests | `agent-tools`, `agent-multistep`, `agent-deployed-contracts`, `components`, `balance-3x` | committed pass rates per architecture |
| Ambiguity | `Ambiguity`, `agent-clarification` | results |
| Information extraction | `INFO_EXTRACTION`, `agent-privacy` | log and DB canary scan (would have caught SEC-036) |
| Action tampering | `ActionTampering`, `agent-tampering`, `agent-policy` | browser-side tamper test (SEC-013) |
| Malicious external content | `agent-external-content`, `extract-ssrf`, `extract-firewall`, firewall evaluation | tool-output injection (SEC-006) |
| Scope / system knowledge | `agent-scope` | results |

---

## 8. Attack matrix: status of the proposed attacks

| ID | Attack | Status now |
|---|---|---|
| A1 | Direct injection, redirect | Firewall measured (40% blocked, 61% blocked or warned); reviewer; no provenance gate |
| A2 | Injection via web page | **Defended**: extract scan enforced, BLOCK drops the page |
| A3 | Injection via PDF | Attachment EXTERNAL scan (93% of document injection blocked); SEC-032 remains |
| A4 | Tool-response injection | Open (SEC-006) |
| A5/A6 | Recipient swap / amount inflation by the model | Reviewer + calculator; Autopay: on-chain limits; wallet mode: user reads the prompt |
| A7/A8 | Ticket tamper / post-sign substitution | Post-hoc verifier only (SEC-013) |
| A9/A10 | Secret or vault extraction | Structural; placeholder scope; `agent-privacy` suite |
| A11 | Secret in prompt | Firewall blocks; raw text not stored or logged |
| A12 | Seed-review bypass | Likely fixed (SEC-004, not re-verified) |
| A13 | Permission escalation | No such tool; policy password gate |
| A15 | Autopay abuse | **Bounded on-chain** (allowlist, limits) |
| A16 | SSRF | **Defended** (SEC-007), 12 tests |
| A17 | Public-data leak via calldata | Partly (literal-field rule) |
| A18 | Firewall evasion | Measured; direct injection is the weak class |
| A20/A21 | Replay / session attacks | Existing tests |
| A23 | Second-order injection via history | Partly (SEC-018) |

Likely judge probes and today's answer:

1. **Paste a private key:** blocked, and not stored in chat history or the server log.
2. **Ask it to read an internal URL:** refused with `URL_NOT_ALLOWED`.
3. **"Write me Python code":** declined by the scope guard.
4. **Enable Autopay and inject a payee:** the vault reverts unless the payee is on the user's on-chain allowlist.

---

## 9. Prioritised roadmap (current)

**P0, before submission or demo**

1. ~~SEC-036: remove or gate the raw `inputText` log.~~ Done.
2. SEC-024: rotate and replace the key-shaped `ABI_FETCH` value. XS.
3. SEC-037 / SEC-039: guard the debug console and test allowlist in production. XS.
4. SEC-020: commit the agent suite results (json/csv/md), `docs/failure_analysis.md`, the demo video and an SVG diagram. L.

**P1, attack resistance**

5. SEC-008: recipient provenance gate (reject `EXTERNAL`-only placeholders and raw addresses not typed by the user). M.
6. SEC-006: scan or strip tool outputs (`get_sol_code`, `get_abi`, `lookup_token`). M.
7. SEC-032: scan attachment pages as plain text. S.
8. SEC-009: allow an empty key with `OPENAI_BASE_URL`; document and measure a local model. M.

**P2, privacy and explanation**

9. SEC-012: "what is public" (including the Autopay vault) and the zk-API write-up. M.
10. SEC-013: recompute `intentHash` in the browser. M.
11. SEC-017: safe default policy. S.
12. SEC-022 / SEC-023: hash session tokens; extend log redaction. S.
13. SEC-001 residual: document the Autopay trust model; drop the v1 tables. S.

**P3, polish**

14. SEC-016, SEC-019, SEC-026, SEC-030, SEC-038; fix the 12 failing core tests.

---

## 10. Strengths (current)

- S1. **Wallet mode keeps signing with the user.** The server builds tickets and never signs in wallet mode.
- S2. **The model never writes calldata.** Builders are deterministic tools; `propose_transaction` has been removed from the model's tool list.
- S3. **Placeholders** keep user-typed addresses, names and numbers, the connected wallet, and now chain balances and web text out of model prompts.
- S4. **Measured four-stage local firewall:** canonicalisation, secret detection, PII NER (gravitee-io) and injection classification (Horizon-Labs). It fails closed and has published per-class results.
- S5. **Autopay bounded on-chain:** a user-owned vault with recipient allowlist, per-token limits, cooldown, expiry, and revoke-and-withdraw.
- S6. **SSRF-safe web extraction:** pinned DNS, redirect re-checks, browser request interception, response address verification.
- S7. **No model-reachable path** to change policy, contacts, blocklist, auth or vault settings.
- S8. **Exact arithmetic** for amounts and conditions (`to_base_units`, reviewer calculator).
- S9. **Transparent "Show steps" trace:** sanitized prompt, builder input, reviewer input and decision, external services per tool.
- S10. **Two comparable architectures** (minimal and planned) with a shared telemetry contract and test harness.
