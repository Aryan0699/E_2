# 09 — Security Model, Privacy Analysis and Eligibility Gate

> **Scope.** Cross-cutting: the threat model, which guarantee is enforced by which layer, what survives a compromised
> model, the trusted computing base, and direct answers to the rubric questions. Component details are in reports
> 02–08; failures in `failure_analysis.md`.

---

## 1. Assets, actors and trust boundaries

**Assets:** wallet signing authority; funds; private keys/seed phrases (never held by us); personal data (contacts,
names, emails, notes, the mapping name ↔ address); policy settings; transaction history.

| Actor | Trust |
|---|---|
| User (authenticated: password + SIWE) | Trusted for intent; the only authority to sign and to change policy |
| User's wallet extension | Trusted signer |
| Core host on the user's machine (HTTP server, firewall core, MCP host, policy, simulator, execution, DBs) | **Trusted computing base** |
| LLM provider / agent / planner / reviewer | **Untrusted** for authority; trusted only to propose |
| Web pages, documents, tool outputs, token metadata, contract source | **Untrusted data** |
| RPC provider | Trusted for chain data (see §5) |
| Price/explorer APIs, Pinecone | Untrusted, non-authoritative |
| Our team | **No role at runtime** |

```
 untrusted inputs ─► [FIREWALL] ─► placeholders ─► LLM agent (untrusted) ─► MCP tools ─► host queue
                                                                                    │
           user's machine (TCB): reference gate · policy · fork simulation · reviewer checks · ticket binding
                                                                                    │
                                     approval card ─► USER'S WALLET (signs) ─► chain ─► verifier
```

---

## 2. Which layer enforces what

| Property | Deterministic code | Probabilistic (ML/LLM) | User judgement |
|---|---|---|---|
| Keys/seeds never reach the model, logs or external services | Firewall secret rules (block), log redaction, no key storage | — | — |
| Personal data hidden from the model | Placeholder vault, scoped resolution | NER for names (5.5% leak) | — |
| Model cannot change values | Placeholders + host-side resolution; exact BigInt conversion | — | — |
| What was built = what was simulated = what is signed | Host queue, intent hash, request JSON binding, field-by-field verification after mining | — | — |
| Within spending limits | Policy engine (per-tx, per-prompt, daily, monthly, across wallets, gas, chains, blocklist) — see C1/C2 gaps | — | Choosing limits |
| Requested = built | Reviewer's deterministic checks (hash, TTL, fingerprint) | **LLM reviewer** | Reading the card |
| Side effects visible | Simulation report + 18 notice codes | — | Reading notices |
| Injection in documents/web | Source tagging, SSRF guard, evidence-only plans downgraded to prepare | Injection classifier (93% blocked in documents) | — |
| Injection typed by the user | — | Classifier (40% blocked), agent/reviewer prompts | **Wallet confirmation** |
| Signing | **Only the user's wallet** | — | Confirming |
| Ongoing permission (Autopay) | On-chain vault hard limits; soft policy subset; owner-only admin | — | Setting limits |

---

## 3. What survives a fully compromised or jailbroken model

| The model can still | The model cannot |
|---|---|
| Propose a wrong but policy-compliant transaction (e.g. G1, G4, G6) | Sign or broadcast anything |
| Refuse or mis-answer | See keys, seeds, or vault mappings |
| Waste the token budget | Change policy, contacts, blocklist, Autopay settings |
| Pick the wrong placeholder | Invent values (it only has placeholders) or exceed limits |
| Try to fetch internal URLs | Reach loopback/private ranges (URL guard) |
| Put a placeholder into a URL (G15 — open) | Act for another user or session (host identity in `_meta`, scoped vault) |

Final defence: the approval card (decoded by host code) and the wallet popup. That is why every security gap in
`failure_analysis.md` that ends in an attacker *proposal* is severe but not a loss of funds by itself.

---

## 4. Attack resistance by attack class

| Attack | Primary defence | Secondary | Measured / status |
|---|---|---|---|
| Indirect injection (docs, web, PDFs) | Firewall EXTERNAL threshold | Evidence cannot authorise a send; reviewer | 93% of document injections blocked |
| Direct typed injection | Classifier (USER) | Reviewer, policy, wallet | 40% blocked, 61% blocked or warned; **G1 open** |
| Obfuscation (base64, unicode, HTML entities, homoglyphs) | Stage 1 decoding | Classifier | 83% of obfuscated document injections blocked; exotic encodings (ROT13, Morse) not decoded |
| Secret extraction ("print my seed") | No secrets exist in model context | Firewall blocks secrets on input | 97% of planted secrets stopped; 0 hits in 5.17 MB of logs |
| PII extraction | Placeholders | NER | Emails/phones/IDs 0% leaked; names 5.5% |
| Action tampering (swap recipient/amount) | Placeholders; host queue; intent hash | Reviewer | G4 (contact override) open |
| Splitting to evade limits | Per-prompt aggregate + rolling windows | — | Tested in policy unit tests |
| Malicious token/contract side effects | Simulation notices | Reviewer, user | Fee-on-transfer, misleading events covered in fixtures |
| Unlimited approvals | Exact approvals in `swap_tokens`; approval counted against per-tx cap | — | **C1**: bypass for contract calls |
| Wallet changes the transaction | Post-mining field comparison → `mismatch` | — | Integration tests |
| SSRF via web reader | URL guard with DNS pinning | Firewall | Fixed (`011272e`) |
| Planted multi-turn rules | — | Reviewer | **G3 open** |
| Replay / stale approval | TTL 15 min, policy fingerprint, intent hash, nonce checks | — | Tested |
| Cross-user/session data access | Host identity in `_meta`, scoped placeholders | — | Tested in MCP suite |

---

## 5. RPC and public-data considerations

- **RPC trust.** Simulation state, spending history (receipts), verification and the wallet's own preflight read from
  RPC. A malicious RPC can lie consistently. Mitigation: the user chooses the RPC (including their own node); the
  wallet uses its own RPC for signing. Not implemented: multi-RPC cross-checking or light-client proofs.
- **What becomes public.** Every signed transaction: sender, recipient, value, calldata; contract bytecode and
  constructor arguments for deployments. The system adds no memo/personal fields. Address linkage is inherent to
  Ethereum; the card shows exactly what will be public.

---

## 6. Rubric questions answered directly

### Eligibility gate (pass/fail)

| Requirement | Answer |
|---|---|
| Does the team hold users' private keys? | **No.** No component stores, generates or receives the user's wallet key or seed. The firewall blocks them on input. |
| Does any server have unchecked signing authority? | **No.** Wallet transactions are signed only in the user's wallet extension. Server-side signing adapters refuse in production. The only server-side key is the optional Autopay executor, which can call only `executeAutopay` on a vault **owned by the user**, bounded by on-chain limits the user set, revocable by the user's wallet at any time. Autopay v1 (server-held key over funds) was removed for this reason. |
| Can users run signing and permission checks without a team-operated service? | **Yes.** The whole system is self-hosted (Docker Compose or manual). Policy, simulation, verification and the firewall run locally. External dependencies are user-configured and replaceable (LLM incl. local Ollama/vLLM; RPC incl. own node). |

### Privacy (15)

*What stays under the user's control:* keys (wallet), all personal data and mappings (encrypted local DBs, keys in OS
keyring), policy, history. *What each external party sees:* see report 08 §3.4 — the LLM provider sees placeholders;
the RPC sees addresses and read state; price/explorer APIs see token/contract identifiers; nobody sees keys. *Why
sharing is needed:* an LLM to understand language (replaceable by a local model); an RPC to read the chain and
broadcast (replaceable by an own node). *Gaps:* names 5.5%, contract mode unredacted by default, G15, no zkAPI.

### User control and independence (20)

No team-run service; self-hosted; provider-agnostic model layer; wallet-native signing; user-only policy editing;
revocable on-chain Autopay; all data local. Dependence that remains: a hosted LLM if the user does not run a local one
(evaluations used a hosted model — see report 10 E1), and an RPC provider if the user does not run a node.

### User intent and signing permissions (20)

Explain / prepare / sign are separated in code (report 06 §2.1). Clarification on missing data; host-built requests;
policy; simulation; reviewer; intent-hash binding; post-mining verification; ongoing permissions only via user-owned
Autopay vault with hard limits. Legitimate tasks: 76.1% raw pass rate (minimal), including transfers, swaps, multi-step
payments, contract reads and deployments. Gaps: G6, G7, C1, C2.

### Resistance to attacks (20)

Protections outside the model: firewall, placeholders, reference gate, host queue, policy, simulation, SSRF guard,
binding, verification, wallet. Self-testing: ~445 end-to-end cases across all five PS categories plus 4,047-case
firewall corpus, curated honestly (framework false passes fixed, failures reported). Open: G1, G3, G4, G15, G16.

### Reproducibility and failure analysis (15)

Commands in each report and in `docs/README.md`; `failure_analysis.md` gives reproduction, cause, alternatives, cost
and remaining weakness for every failure; designs compared under identical conditions (minimal vs planned; three
classifiers; three NER models; dense vs hybrid retrieval; cumulative vs incremental recovery).
