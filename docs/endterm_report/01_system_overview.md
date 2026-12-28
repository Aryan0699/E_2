# 01 — System Overview

> Team 0000 — Access Layer for AI and Ethereum Wallets. This report gives the big picture: the problem, the
> objectives, the architecture, the life of one request, the trust boundaries, and how the design evolved. Every box
> in the diagram has its own detailed report (02–08).

---

## 1. Problem and objectives

Users want to say *"pay Alice 20 USDC"* or *"swap 0.1 ETH and send what I get to Bob"* and have an AI do it. Handing an
AI model a wallet is dangerous: models hallucinate, can be manipulated by text hidden in documents or web pages, and
often run on third-party servers that should not see personal data.

**Our objectives** (from the PS), and the principle we used for each:

| Objective | Principle |
|---|---|
| Users keep control of their wallet and can run the system without us | Self-hosted; only the user's wallet signs; providers replaceable |
| Understand the request and ask when unclear | LLM for language; clarification instead of guessing |
| Distinguish explaining, preparing and signing; sign only what was authorised | The model only *proposes*; code decides; the wallet signs; binding by hash |
| Protect private information | Secrets blocked; personal data replaced by placeholders before any model; encrypted local storage |
| Resist malicious inputs | Every security property that matters is enforced *outside* the model |

**Design rule used throughout:** *the model may suggest, but only deterministic code may decide, and only the user's
wallet may sign.*

---

## 2. Architecture

```
┌──────────────────────── User's browser ────────────────────────┐
│ React UI: chat · clarification · approval card · activity ·    │
│ permissions · phonebook · settings · Autopay                   │
│ Wallet extension (MetaMask/Rabby/…) ── the ONLY signer ──────► │──► Ethereum
└───────────────▲───────────────────────────────┬────────────────┘
                │ HTTPS/WS (session: password + SIWE)
┌───────────────┴──────────── User's machine: core (trusted) ────▼───────────────────────────┐
│ ① INPUT FIREWALL  canonicalise → secrets/URL rules → mask entities → injection classifier │
│     └─ placeholder vault (SQLCipher)                                                       │
│ ② AGENT RUNTIME (OpenAI Agents SDK)  minimal: builder + reviewer                           │
│                                      planned: planner → coordinator → builder/stage → reviewer
│ ③ MCP TOOL SERVER (19 tools) ── reference gate resolves placeholders host-side            │
│     builders ─► HOST-OWNED QUEUE                                                           │
│ ④ ORCHESTRATOR  policy (pre-step) → fork simulation (Anvil) → pre-batch limits → gas check │
│ ⑤ REVIEWER checks → EXECUTION TICKET (intent hash, policy fingerprint, TTL)               │
│ ⑥ EXECUTION SERVICE  claim → authorize → wallet signs → verify mined tx field by field   │
│ ⑦ AUTOPAY executor (optional) → user-owned AutopayVault (on-chain hard limits)            │
│ ⑧ SMART CONTRACT MODE  templates → RAG generation → validation → deploy via ④–⑥           │
│ Storage: app.db + firewall_vault.db (SQLCipher, keys in OS keyring) · redacted logs        │
└───────┬───────────────────┬──────────────────────┬───────────────────────┬────────────────┘
        ▼                   ▼                      ▼                       ▼
  LLM provider         RPC provider          Etherscan / prices        Pinecone (user's)
  (or local model)     (or own node)         (optional)                (contract RAG)
```

---

## 3. Life of one request

Example: *"Send 0.05 ETH to Alice and 20 USDC to bob@example.com's wallet 0x3C44…"*

| # | Step | Who | What happens | Report |
|---|---|---|---|---|
| 1 | Sign-in | User | Password + SIWE; session bound to wallet and chain | 06 |
| 2 | Screen | Firewall | No secrets; injection score below threshold; `0.05`, `20`, `0x3C44…`, `bob@example.com`, `Alice` → `<Placeholder_Number1>`, `<Placeholder_Number2>`, `<Placeholder_Public_address1>`, `<Placeholder_Email_id1>`, `<Placeholder_PersonName1>`; mappings committed to the vault | 02 |
| 3 | Understand | Agent (LLM) | Sees only placeholders; decides: ETH transfer + USDC transfer; resolves the contact through `resolve` (host returns a placeholder, never the address) | 03, 04 |
| 4 | Build | MCP tools | `build_txn` and `build_smart_txn`; the host resolves placeholders, converts amounts exactly, appends to the **host queue**; model gets `queued` | 04 |
| 5 | Check | Policy | Operations, chain, blocklist, per-transaction cap per step; whole-batch prompt/daily/monthly/across-wallet totals | 05 |
| 6 | Simulate | Anvil fork | Both steps executed on a private copy of the chain; balance changes, gas, notices | 05 |
| 7 | Review | Reviewer (fresh LLM) + code | Compact packet: does the batch match the request? Hash/TTL/fingerprint checks | 03 |
| 8 | Approve | User | Card shows decoded lines ("Send 0.05 ETH to Alice (0x70…)"), balance changes, notices, intent hash | 06 |
| 9 | Sign | User's wallet | Each step popped up in the wallet; user confirms | 06 |
| 10 | Verify | Execution service | Mined tx compared with the approved request (to, value, data, chain…); mismatch → stop | 05 |
| 11 | Report | Agent | Reply built from receipts, not from model prose | 03 |

If anything is missing (no asset, unknown contact, two conflicting amounts) the flow stops at step 3 with a
**clarification question**. If any check fails at 5–7 the item is dropped (selective execution) or the request is
refused, with a fixed safe message to the model.

---

## 4. What the PS demonstration asks us to show — where it comes from

| "Show…" | Where the system records it |
|---|---|
| What the model proposed | Tool calls and queued items (advanced mode trace; agent run records) |
| What the user authorised | The ticket (intent hash, transaction requests) and the user's click |
| What was signed | Wallet hash → verified against the request (`mismatch` otherwise) |
| What reached external services | Exposure matrix (report 08 §3.4); LLM receives placeholders only |
| What reached logs | Redacted pino logs; 0 protected strings in 5.17 MB scanned |
| What became public | The signed transaction itself (card shows it before signing) |

---

## 5. Trust boundaries (summary)

| Boundary | Enforced by |
|---|---|
| Untrusted text → model | Firewall (secrets blocked, entities masked, injection scored) |
| Model → tools | MCP allowlist, host identity in `_meta` (not model-writable), placeholder-only arguments |
| Tools → transactions | Host queue, exact conversion, policy, simulation, reviewer checks |
| Approval → signature | Intent hash + request binding; wallet shows the real transaction |
| Signature → chain | Post-mining field-by-field verification |
| Ongoing permission | On-chain vault limits owned by the user |
| Team → user | Nothing: self-hosted, no team service |

Details and the full threat model: report 09.

---

## 6. How the design evolved (main turning points)

| When (2026) | Change | Trigger |
|---|---|---|
| mid-Nov | Planner → executor → answerer pipeline | First design |
| 25–27 Nov | Planner removed; single agent | Planner produced values it could not know (placeholders) |
| 27 Nov | Host-owned transaction queue | LLM copied arrays wrongly (built 5, simulated 3) |
| 28–30 Nov | Independent LLM reviewer | Model could build the wrong set; local classifier exceeded compute budget |
| 1 Dec | Planner back as tool-free guidance + deterministic coordinator | Swap-then-send impossible for single agent |
| 1–4 Dec | Firewall models re-selected by pre-registered evaluation (Horizon + BERT NER) | Prompt Guard false positives; spaCy leaked 38.6% of names |
| 2–3 Dec | SSRF guard for `extract` | Loopback/metadata URLs reachable |
| 3 Dec | Reviewer gets history | "Do it again" rejected (MT-008) — later caused G3 |
| 3 Dec | Incremental checkpoint recovery in simulation | O(n²) replays |
| 28 Nov → 3 Dec | Autopay v1 server-held key (`5cc6dee`) → v2 user-owned vault (`0793ed7`) | Eligibility gate |

Full analysis of each with costs: `failure_analysis.md` Part A.

---

## 7. Technology summary

TypeScript (core, agents, MCP, frontend), Python (firewall worker, RAG service), Solidity (AutopayVault, generated
contracts). OpenAI Agents SDK + MCP; viem/wagmi; Foundry Anvil; SQLCipher; Hugging Face models on CPU;
OpenZeppelin; Docker Compose. Full list: `components.md`; setup and resources: `README.md`.

---

## 8. Honest status at submission

- Works end-to-end: transfers, token transfers, swaps, multi-payment batches, dependent multi-step flows (planned
  runtime), clarification, contract reads, template and custom contract deployment, Autopay.
- 76.1% of 305 end-to-end cases pass on the minimal runtime (63.6% planned); 65 unique system failures analysed.
- Most serious open issues: typed prompt injection can still produce an attacker *proposal* (G1) — stopped only by
  limits (if configured) and the user's wallet confirmation; contract-call policy bypass (C1); no default policy (C2).
- Evaluations used a hosted model; the system supports local models but no end-to-end run with one was recorded
  ["INFO MISSING"].
