# Components

> Team 0000 — Access Layer for AI and Ethereum Wallets.
>
> This document lists (1) the **existing components** we used, (2) the **access-layer functionality we built**, and
> (3) for every component, **what information it can access** and **what signing authority it has**. Detailed design
> of each built component is in reports `02`–`08` of this folder.

**Summary of signing authority.** Only the **user's own wallet** signs transactions that move user funds. No
component built or operated by the team holds a user key. The single optional server-side key (Autopay executor)
can only call `executeAutopay` on a vault contract owned and configured by the user, within on-chain limits the user
set.

---

## 1. Existing components used

| Component | Version / identifier | Used for | Where it runs | Information access | Signing authority |
|---|---|---|---|---|---|
| **LLM (any OpenAI-compatible provider)** — evaluated with `gpt-6-luna`; presets for OpenAI, Groq, OpenRouter, DeepSeek, Gemini-compatible, **local Ollama / vLLM** | user-selected | Understanding requests, planning, building, reviewing | Provider or user's machine | Sanitised prompts with placeholders, tool summaries, public token data | **None** |
| OpenAI Agents SDK (JS) | — | Agent loop for builder / planner / reviewer (tracing disabled) | Core | Same as LLM | None |
| Model Context Protocol SDK | — | Tool server (stdio) and client | Core | Tool arguments (placeholders) and results | None |
| Horizon-Labs/prompt-injection-guard-base (ModernBERT) | rev `fc071c57…` pinned | Injection classifier (firewall stage 4) | Local CPU | Masked text only | None |
| gravitee-io/bert-small-pii-detection | pinned | Name / PII detection (stage 3) | Local CPU | Raw user text (local) | None |
| Microsoft Presidio | — | Pattern recognisers around the NER | Local | Raw user text (local) | None |
| `eth_keys` (Python) | — | Deriving the user's own address from a pasted key to detect own keys | Local | A pasted key (in memory, then blocked) | None |
| viem | — | Chain reads, encoding, transaction verification | Core, frontend | Public chain data, user addresses | None (no keys) |
| wagmi (`injected()` connector) | 3.7.11 | Connect the user's browser wallet and request signatures | Browser | Connected address/chain | Requests signatures; the **wallet** signs |
| **User's wallet extension** (MetaMask, Rabby, any EIP-1193) | user's | **Signing** | Browser | The exact transaction to sign | **Signs all user-fund transactions** |
| Foundry Anvil | v1.10.1 | Private local fork per simulation | Core (loopback) | Simulated transactions; impersonates the account (no key) | None (no broadcast) |
| Foundry forge, Slither | — | Contract tests and static analysis | RAG service | Generated contract source | None |
| Uniswap V3 (`exactInputSingle`, QuoterV2) | on-chain | Swaps and quotes | Chain | Public | None |
| OpenZeppelin Contracts / Wizard | 5.7.0 / 0.10.17 | Audited contract templates | Core | Contract options | None |
| solc | 0.8.39 | Compilation (pinned) | Core / RAG | Source | None |
| CREATE2 deterministic deployer | `0x4e59b448…` | Predictable deployment addresses | Chain | Public | None |
| SQLCipher (`better-sqlite3-multiple-ciphers`) | — | Encrypted local databases | Core | All local data | None |
| OS keyring | OS | DB and Autopay master keys | User's OS | Keys | None |
| Ethereum RPC (default: public Sepolia endpoint; user-configurable) | — | Chain reads, fork state, receipts | Provider or user's node | User addresses, read state, IP | None (read; broadcast is from the wallet) |
| Etherscan API | — | ABI / source lookup | Provider | Contract addresses | None |
| CoinGecko / CoinPaprika | — | Prices | Provider | Token identifiers | None |
| `bge-base-en-v1.5`, BM25, Pinecone (user's own account) | — | Contract RAG retrieval | RAG service / Pinecone | Query embeddings | None |
| Groq `gpt-oss-120b` (default contract generator; user-replaceable) | — | Contract requirement extraction and generation | Provider | Contract request (unredacted by default) | None |
| Tesseract, Poppler, crawlee, Playwright, Readability | — | OCR and web extraction | Core | Attachments, fetched pages | None |
| Express, ws, zod, pino, React, Vite, Tailwind, vitest | — | Server, validation, logging, UI, tests | Core / browser | — | None |

---

## 2. Access-layer functionality built by the team

| Built component | What it does | Report |
|---|---|---|
| **Input firewall** | 4-stage pipeline: canonicalise/decode → secret & seed rules + URL screening → entity masking → injection classifier; atomic vault commit; USER vs EXTERNAL thresholds; cross-turn seed detection; own-key derivation | 02 |
| **Placeholder vault + reference gate** | Scoped placeholders (user + session + source), host-side resolution in tool arguments, output masking, provenance, exact rational BigInt arithmetic over hidden values | 02, 04 |
| **Agent runtimes** | Minimal (builder + fresh reviewer) and planned (tool-free planner + deterministic coordinator + builder per stage + reviewer); clarification; token budgets; receipts decide outcomes | 03 |
| **Host-owned transaction queue** | Builders append to a private queue; `simulate_transaction` takes no model input | 03, 04 |
| **Intent reviewer + deterministic review checks** | Compact packet, boolean comparator; intent hash, TTL, policy fingerprint, mismatch and correction limits | 03 |
| **MCP tool suite (19 tools)** | Chain reads, token lookup, ABIs, prices, builders, swaps, conversions, contact resolution, SSRF-guarded `extract`, simulation/execution records | 04 |
| **Policy engine** | Per-wallet and across-wallet limits, chains, operations, blocklist, gas; pre-step, pre-batch, post-simulation stages | 05 |
| **Fork simulator** | Anvil session pool, cumulative steps, revert classification, intent-to-effects notices, incremental checkpoint recovery | 05 |
| **Execution tickets & verifier** | Claim/authorize/submit protocol, dependency ordering, field-by-field verification of mined transactions, replacement tracking, reconciliation | 05 |
| **Autopay v2** | `AutopayVault.sol` (user-owned, hard limits) + soft policy + gas-only executor | 06 |
| **Frontend** | Chat, clarification, approval card, signing runner, permissions, phonebook, provider settings, activity, Autopay | 06 |
| **Auth** | Password (scrypt) + SIWE, sessions per wallet+chain, password re-check for policy edits | 06 |
| **Smart Contract Mode** | Template-first routing, requirement extraction with verbatim quotes, RAG generation, validation (Slither, blind tests, mutation), risk score, user-code analysis | 07 |
| **Encrypted storage & logging** | Two SQLCipher DBs, keyring keys, sealed provider keys, log redaction | 08 |
| **Evaluation harness** | End-to-end runner, evaluators, redaction scanning, architecture comparison | 10 |

---

## 3. Information access and signing authority of built components

| Built component | Sees real private data? | Sees secrets? | Can sign? | Can change user permissions? |
|---|---|---|---|---|
| Firewall worker (Python) | Yes (local, transient) | Detects and blocks; never stores | No | No |
| Firewall core / vault (TS) | Yes (stores mappings, encrypted) | No (secrets are blocked, not stored) | No | No |
| LLM agent / planner / reviewer | **No** — placeholders and fixed-vocabulary summaries | No | **No** | **No** |
| MCP tool server | Placeholders in, masked outputs; host resolves values | No | No | No (no policy/contact/Autopay write tools) |
| Reference gate (host) | Yes (resolves values for tools) | No | No | No |
| Policy engine | Yes (amounts, recipients, history) | No | No — deny only | No (read only) |
| Simulator (Anvil fork) | Yes (calldata, addresses) | No | No — impersonation on a local copy, never broadcasts | No |
| Execution service / verifier | Yes | No | No — hands requests to the wallet; verifies after | No |
| Frontend | Yes (user's own data) | No | No — requests wallet signatures | Via user actions only (password re-check for policy) |
| Autopay executor (core) | Ticket data | Holds the **executor key** (gas only) | **Only** `executeAutopay` on the user's vault, bounded on chain | No (vault admin is owner-only) |
| Smart Contract pipeline | Contract request (real values unless redaction on) | No | No — deployment goes through the wallet | No |
| Evaluation harness | Synthetic test data only | Synthetic only | Anvil test keys only | — |

---

## 4. What the team operates

**Nothing at runtime.** The system is self-hosted by the user (Docker Compose: `web`, `core`, `rag`, or a manual
install). The team does not run a server, relay, RPC, model endpoint, analytics or telemetry endpoint.
