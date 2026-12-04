# 08 — Storage, Logging and External Communication

> **Component scope.** Encrypted local storage (`core/src/db/`, `core/src/secrets/`, the firewall vault), logging
> (`core/src/logger/`), every outbound connection the system makes (LLM providers, RPC, price/explorer APIs, Pinecone,
> model downloads), deployment (`docker-compose.yml`, `docker/`) and the provider-independence story.
>
> **Rubric areas served:** Privacy ("what stays under the user's control, what can each external party see, and why
> does anything need to be shared"), User control & independence (no team-operated service, replaceable providers),
> Protecting private information in logs and public data.

---

## 1. Motivation and Challenges

The access layer handles three kinds of private information:

| Kind | Examples | Where it must never go |
|---|---|---|
| Secrets | Private keys, seed phrases, API keys, passwords | Model input, external requests, logs |
| Personal data | Contact names, emails, phone numbers, notes, the mapping "Alice = 0xabc…" | Model input (only placeholders), external services beyond what is needed |
| Wallet data | Addresses, balances, transaction history | Shared only where needed for the task (RPC, the chain itself) |

Challenges: a self-hosted system still needs remote services (an LLM, an RPC node, prices); data at rest on a laptop
can be copied; logs are written by many components; public chain data is permanent.

---

## 2. Design Decisions

| Decision | Alternatives | Why |
|---|---|---|
| **Everything runs on the user's machine** (Docker or manual) | Hosted SaaS | No team-operated intermediary; eligibility gate and "user control" rubric |
| **SQLCipher** (encrypted SQLite via `better-sqlite3-multiple-ciphers`) for both databases | Plain SQLite; Postgres | Encryption at rest with no server; single file per DB |
| **Two separate databases:** `app.db` (53 migrations: users, sessions, policy, phonebook, chats, tickets, Autopay…) and `firewall_vault.db` (placeholder ↔ real value mappings) | One DB | The vault is owned by the firewall core only; separation limits blast radius |
| **Keys in the OS keyring** (no env-var fallback); file backend only for Docker (volume `/run/e2-secrets`) | Key in `.env` | Keys never sit next to the data or in shell history |
| Provider API keys sealed with **AES-256-GCM** in the DB | Plain text config | Key file theft alone is not enough |
| Placeholders instead of values to the LLM | Send raw text; local-only LLM | Works with any provider; the provider sees structure, not identities |
| **pino** structured logs to stderr with **redaction paths** | Ad-hoc console logs | Central, testable redaction |
| Read-only public RPC default (publicnode Sepolia), user-replaceable | Team-run RPC | No team service; user may run their own node |

---

## 3. Architecture and Implementation

### 3.1 What is stored where

| Store | Contents | Protection |
|---|---|---|
| `app.db` (SQLCipher) | Accounts (scrypt password hash), wallets, sessions, per-wallet/across-wallet policy, phonebook + blocklist, chat history (placeholder form), tickets/steps/hashes, spending history, Autopay vault records, soft policy, executor key (encrypted), sealed provider API keys, settings | Encrypted at rest; key in OS keyring |
| `firewall_vault.db` (SQLCipher) | Placeholder ↔ real value, scoped by user + session + source, provenance | Encrypted; written atomically only after a request is allowed; owned by the firewall core |
| OS keyring | DB keys, Autopay master key | OS-protected |
| Browser `localStorage` | Pending transaction hash for reload recovery; UI preferences | Same-origin |
| Logs (stderr) | Structured events, with redaction | See §3.3 |
| **Not stored anywhere** | User wallet private keys / seed phrases | — |

**Retention.** Deleting a chat deletes its vault mappings. There is no time-based retention or automatic purge
["INFO MISSING": no retention period was decided].

### 3.2 Data segregation

Placeholders are scoped by (user, chat session, source). A placeholder from another user or chat does not resolve
(`REFERENCE_NOT_FOUND`). Sessions are bound to (user, wallet, chain). Tool calls carry host identity in
`_meta["wallet-agent/host"]`, which the model cannot write (report 04).

### 3.3 Logging

- pino with redaction paths for secrets, tokens, passwords, keys and raw prompts.
- `CONSOLE_LOG_MODE=debug|firewall` prints values for development — **must be off in a real deployment**.
- `ORCHESTRATOR_LOG_RAW` is refused in production mode.
- The firewall worker logs reason codes and timings, not matched text.
- Known gap: a raw attachment log line and the contract pipeline's stderr length/debug lines (see limitations).

### 3.4 External services — exposure matrix

| External party | Why it is needed | What it can see | What it cannot see | Replaceable? |
|---|---|---|---|---|
| **LLM provider** (main agent, planner, reviewer) | Understanding requests | Sanitised prompts with placeholders, tool summaries, token/price public data, timing, the user's IP via our server | Keys, seeds, contact identities, real addresses/amounts in user text | Yes: any OpenAI-compatible endpoint incl. local Ollama/vLLM |
| **Contract LLM** (Smart Contract Mode) | Requirement extraction, generation, tests | The contract request **with real values** (redaction off by default) | Wallet keys | Yes |
| **Ethereum RPC** (default publicnode) | Balances, simulation fork state, receipts, nonce, gas | The user's address(es), every state the simulation reads, mined tx lookups, IP | Simulated transactions (run locally), private data | Yes: any RPC incl. own node |
| **User's wallet RPC** | Signing/broadcast | The signed transaction (public anyway) | — | Wallet setting |
| Etherscan | ABI/source lookup for contract interaction | Contract addresses queried | User identity (except IP/API key) | Optional |
| CoinGecko / CoinPaprika | Token prices | Token symbols/addresses queried | Wallet addresses | Optional |
| Pinecone (user's own account) | Contract RAG index | Query embeddings | Wallet data | Yes (Qdrant was used earlier) |
| Hugging Face | Model downloads at **build time only** | That the models were downloaded | Any runtime data | Mirror/offline cache |
| Websites fetched by `extract` | User-requested content | Our server's IP, the URL | Anything else; SSRF-guarded | — |
| WalletConnect / analytics / telemetry | — | **Not used** | — | — |
| **Our team** | — | **Nothing** | — | — |

### 3.5 Public on-chain data

Anything signed becomes public forever: sender, recipient, amount, calldata, contract bytecode. The system does not
add personal data to calldata (no memo fields); contract deployments contain only what the user specified. The approval
card shows the exact transaction so the user sees what becomes public. Linkage by address is inherent to Ethereum.

### 3.6 Privacy-preserving access (zkAPI and similar)

The PS mentions privacy-preserving access to models and services. **Not implemented** ["INFO MISSING": no recorded
rationale]. Remaining linkers an observer could use: the same EOA across requests (on chain and at the RPC), the
client IP at RPC/LLM/price APIs, the sequence of Etherscan/CoinGecko queries, and request timing at the LLM provider.
Mitigations available today: a local model (removes the LLM provider), an own node (removes the RPC), turning off
optional APIs. Not available: anonymous credentials/zkAPI payments, Tor/mixnet routing, per-request RPC rotation.

### 3.7 Deployment and independence

| Mode | Details |
|---|---|
| Docker Compose | `web` (nginx, port 8080 — the only published port), `core` (8787, internal), `rag` (8765, internal); ~12 GB disk; no GPU; Node 24.14.1, Python 3.12, Foundry v1.10.1 |
| Manual | Node ≥ 22.9, Python 3.11–3.14, Foundry; `start.sh` |
| HTTP hardening | Binds 127.0.0.1; CORS exact origins; WebSocket auth in first message; 30 msgs / 10 s |

No component calls a service operated by the team. Every remote dependency (LLM, RPC, prices, Pinecone) is
configured by the user and can be replaced or, for the LLM and RPC, run locally.

---

## 4. Information Access and Authority

Summarised in §3.4. None of the external parties has signing authority. The only parties that see real personal data
are the user's own machine (core, databases) and — by default — the contract LLM for contract requests.

---

## 5. Security Guarantees

**Deterministic:** wallet keys are never stored or transmitted (none exist server-side); databases encrypted at rest
with keyring-held keys; vault mappings never sent to the model; log redaction for configured paths; scoped
placeholders.

**Assumptions:** the user's machine and OS account are not compromised (the core is the trusted computing base); the
user chooses trustworthy RPC/LLM providers or runs them locally.

---

## 6. Evaluation and Limitations

| # | Limitation | Impact | Fix direction |
|---|---|---|---|
| S1 | No time-based retention policy | Chat/vault data kept until chats are deleted | Configurable retention + purge job |
| S2 | Debug console modes print real values | Leak if enabled in production | Refuse in production like `ORCHESTRATOR_LOG_RAW` |
| S3 | A raw attachment log line exists | File content may reach logs | Remove / redact |
| S4 | Contract LLM receives unredacted requests by default | Personal names/addresses to the provider | Default redaction on |
| S5 | Placeholder values can leak into URLs the agent asks `extract` to fetch (resolved host-side) | A user value could appear in an outbound URL | Refuse placeholders in URL paths/queries |
| S6 | Anvil inherits the backend environment; fork URL (may contain an RPC key) visible in process list | Local exposure | Minimal env, URL via env var |
| S7 | No zkAPI/anonymity layer | Provider/RPC can link requests by IP/address | Local model + own node; future anonymous access |
| S8 | Measured resource usage differs between documents (README: 136 ms / 2.0 GB / 8.0 MB vs firewall evaluation: 62.6 ms / 1,974 MB / 5.17 MB) | Inconsistent claims | Re-measure on the submission machine and publish one table |

Resource usage per component: see `docs/README.md` (submission) and report 02 §6 (firewall latency/memory).
