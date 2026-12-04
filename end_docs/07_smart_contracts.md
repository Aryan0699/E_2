# 07 — Smart Contract Mode (Generation, Analysis and Deployment)

> **Component scope.** The contract pipeline in the core (`core/src/contracts/`: `route.ts`, `catalog.ts`,
> `intent.ts`, `pipeline.ts`, `build.ts`, `compile.ts`, `analyze.ts`, `user_deploy.ts`, `risk.ts`, `surrogates.ts`,
> `probes.ts`), the MCP entry tool `build_contract` (`core/src/mcp/mcp_tools/build_contract.ts`) and the Python
> retrieval/validation service (`fsm-scg/rag/`).
>
> **Rubric areas served:** User intent (requirement extraction, clarification, intent checks), Attack resistance
> (generated or pasted code is untrusted), Privacy (what the contract LLM sees), Reproducibility (RAG experiments).
> This is an *extension* of the PS: "interacting with deployed contracts" is in scope; generating new contracts is a
> feature we added and treat as high-risk.

---

## 1. Motivation and Challenges

Users ask for things like "make me a token with a 1M cap that only I can mint" or "deploy this escrow I wrote". Two
risks dominate:

1. **Wrong contract** — the code compiles but does not do what was asked (wrong owner, missing access control,
   funds that can never be withdrawn). An LLM writing Solidity from scratch often produces such code.
2. **Malicious or tricked contract** — prompt-injected requirements, poisoned retrieval context, or a pasted contract
   with a hidden drain.

The pipeline therefore prefers **audited templates** whenever possible, treats any generated or pasted code as
untrusted, tests it against the user's *requirements* (not against its own code), and leaves the final decision and
the deployment signature to the user's wallet.

| Challenge | Example |
|---|---|
| Natural language → precise spec | "only I can mint" ⇒ `Ownable` + `onlyOwner mint`; "1M" ⇒ 1,000,000 × 10^decimals |
| Under-specified requests | "an escrow" — who releases? what if the seller disappears? |
| LLM tests that test nothing | `assertTrue(true)`, or tests that read the code and assert what it does |
| Reproducible builds | Different solc/OZ versions give different bytecode and behaviour |
| Privacy | Contract requests may contain names and addresses |

---

## 2. Design Decisions

### 2.1 Route to templates first (`route.ts:16-32`)

```
requirements mapped to catalog spec ─► mapping errors?            → FIX (ask the agent to correct the input)
                                     ─► tool = custom?            → RAG generation
                                     ─► nothing mapped?           → RAG generation
                                     ─► extra fields (leftovers)? → RAG generation (never ask OZ-only questions)
                                     ─► needs clarification?      → CLARIFY (ask the user)
                                     ─► otherwise                  → OpenZeppelin Wizard template
```

**Catalog** (`catalog.ts`): ERC-20, ERC-721, ERC-1155, Governor and a generic contract, with 12 features (mintable,
burnable, pausable, permit, votes, capped, …) and 8 parameters. A `NOT_SUPPORTED` list names requests the Wizard can
never satisfy so they go straight to custom generation.

**Why templates first:** the OpenZeppelin Wizard output is audited, deterministic code; the LLM only chooses options.
Custom generation is a fallback, carries a non-zero risk score by construction and is kept off supported mainnets
unless explicitly configured.

### 2.2 Pinned toolchain and deterministic addresses

solc **0.8.39**, OpenZeppelin Contracts **5.7.0**, Wizard **0.10.17**. Deployment through the canonical CREATE2
factory `0x4e59b44847b379578588920cA78FbF26c0B4956C` with
`salt = keccak256(abi.encode(owner, artifactId, label))`, so the address is predictable and tied to the owner.
Proxies: UUPS and Transparent supported; Governor ships as a package (token + timelock + governor).

### 2.3 Requirement extraction with verbatim-quote validation

An LLM extracts a structured spec: `requirements`, `actors`, `value_flows`, `order_rules`, `invariants`,
`ambiguities`, `assumptions`. For the custom path every requirement must carry a **verbatim quote** from the user's
request; requirements whose quote does not appear in the text are rejected. This stops the model (or injected text in
retrieved context) from inventing requirements such as "owner can withdraw all funds". If `ambiguities` is non-empty,
the first one is asked to the user as a clarification instead of guessing.

### 2.4 Retrieval-augmented generation (RAG) and why hybrid

| Decision | Alternatives | Why |
|---|---|---|
| Corpus: Solidity docs, OpenZeppelin contracts, Foundry tests, OWASP | Web search | Fixed, reviewable corpus; no live web content (injection) |
| Tree-sitter AST chunking (one declaration per chunk, with pragma/imports metadata); markdown 512-word heading windows | Fixed-size chunks | Chunks are complete, compilable units |
| `bge-base-en-v1.5` (768-d) | Larger embedders | Runs on CPU |
| Pinecone (originally Qdrant) | Local Qdrant | ["INFO MISSING"] — the reason for the switch is not recorded; Pinecone is a hosted service in the user's own account |
| **Hybrid dense + BM25 fused with RRF (k = 60)** | Dense only | Measured: essential-context recall 0 → 1, nDCG@3 0.556 → 0.834 (§6) |
| Single query, top-8 | Multi-query expansion | Multi-query measured worse (nDCG@8 0.44 vs 0.54) |

### 2.5 Validation instead of trust

Generated code goes through: up to **2 generation attempts × 2 repair rounds**; an **intent guard** (requirements still
covered); static rules; **Slither** (High/Medium findings trigger one security repair); **template tests** for known
patterns; **source-blind LLM tests** (a second LLM writes Foundry tests from the *requirements only*, never seeing the
code, so it cannot mirror bugs); forbidden cheatcodes in tests (`vm.store`, `vm.etch`, `vm.mockCall`); **vacuous-test
rejection** (tests that check nothing are removed, not counted as passed); **mutation testing** (≤ 20 mutants: a
removed check that no test notices is reported); coverage of requirements.

### 2.6 Risk score (`risk.ts:229-263`)

Deterministic and advisory: `base 10` (unaudited AI code is never zero risk) + failed behaviour tests (high 25 /
medium 15 / low 8, capped 70) + Slither findings (High 20 / Medium 8, capped 40) + weak (mutation-surviving) functions
(2 each, cap 8) + untested requirements (2 each, cap 6) + 20 if no tests ran. Levels: ≥ 50 high, ≥ 25 medium, else low.
Harness/setup failures are listed separately and never scored as vulnerabilities. A low score is explicitly *not* a
safety guarantee.

---

## 3. Architecture and Implementation

```
User request ─► firewall ─► agent ─► build_contract (MCP)
   ─► requirement extraction (LLM) ─► route
        ├─ openzeppelin: Wizard options ─► solc 0.8.39 compile ─► artifact
        └─ rag: RAG service (loopback, token ≥ 16 chars)
               retrieve (hybrid) ─► generate ─► compile/repair ─► Slither ─► template + blind tests ─► mutants ─► report
   ─► risk score + plain-language findings ─► user reviews
   ─► deploy = ordinary transaction (CREATE2) ─► policy ─► simulation ─► reviewer ─► wallet signs
```

### 3.1 User-supplied code (`analyze.ts`, `user_deploy.ts`)

Pasted Solidity is compiled with the pinned toolchain, scanned (Slither + probes such as `selfdestruct`,
`delegatecall`, `tx.origin`, unrestricted `mint`/`withdraw`, upgrade hooks), and summarised. Deployment uses a
`planHash` that is re-verified before the transaction is built, and `expandArtifact` checks that the bytecode deployed
is the bytecode analysed.

### 3.2 Deployment is just another transaction

The contract pipeline never signs. A deployment becomes `contract_deploy` / `contract_setup` steps in the host queue and
follows the normal path (policy → simulation → reviewer → approval card → wallet). Deploy/setup batches are
all-or-nothing in selective execution (report 05).

### 3.3 Privacy controls

`surrogates.ts` can replace names and addresses with stand-ins (`0x…5afe0001`) and keep numbers as `PH_NUMBER_n`
identifiers whose real values travel separately to the RAG service. This is **off by default**
(`CONTRACT_LLM_REDACTION=off`, `core/.env.example:186`): with it off, the requirement extractor and generator receive
the user's wording with placeholders filled in (`pipeline.ts:155-168`).

---

## 4. Information Access and Authority

| Party | Sees | Authority |
|---|---|---|
| Main agent LLM | Firewall-sanitised request; tool results (status, risk summary) | Calls `build_contract`; cannot deploy without the normal pipeline |
| Contract LLM (requirement extraction, generation, blind tests) | The user's contract request **with real values when redaction is off**; for pasted-code analysis, a compacted form of the source (see C3) | None |
| RAG service (local process) | Requirements, generated code, bindings | Compiles/tests locally |
| Pinecone (user's account) | Query embeddings and index operations | None |
| Groq / user-configured model provider | Same as contract LLM | None |
| Wallet | The deployment transaction | Signs |

---

## 5. Security Guarantees

**Deterministic:** pinned compiler and libraries; template-first routing; verbatim-quote check on requirements;
forbidden cheatcodes; vacuous-test removal; deploy only via the normal policy/simulation/wallet path; analysed bytecode
= deployed bytecode; wallet signature required.

**Probabilistic / advisory:** LLM-generated code and tests; Slither (false positives and negatives); the risk score.

**User judgement:** deploying a custom contract with a medium or high score.

---

## 6. Evaluation and Limitations

### 6.1 RAG experiments (`fsm-scg/rag/RESULTS.md`)

Dataset: 20 contract specifications (SOL-L2-001 … SOL-L6-020); generator GPT-OSS-20B. **Provenance caveat:** the raw
run files were deleted; the numbers are transcribed from the experimenter's record and could not be regenerated.

| Measure | Baseline (LLM only) | RAG dense (E1) | RAG hybrid (E2) |
|---|---|---|---|
| Cases counted | 18 | 17 | 17 |
| Compilation | 11/18 (61.1%) | 10/17 (58.8%) | 9/17 (52.9%) |
| Schema-valid output | — | 14/17 (82.4%) | 15/17 (88.2%) |
| Intent validation | 33% | 77.77% (variant and denominator not recorded) | ← same figure |

| Retrieval @3 | Dense | Hybrid |
|---|---|---|
| Precision / Recall | 0.333 / 0.333 | 0.667 / 0.667 |
| Essential-context recall | 0.000 | 1.000 |
| MRR | 1.000 | 1.000 |
| nDCG | 0.556 | 0.834 |

**Derived meaning:** retrieval mainly improved *doing what was asked* (intent validation 33% → 77.77%), not
compilation; compilation failures are caught and repaired by the validation loop anyway. Hybrid retrieval clearly
found the essential context more often. The sample is small (17–18 cases) and single-run, so the differences in
compilation rate are within noise.

Other: a "Golden-10" comprehension set exists for requirement extraction ["INFO MISSING": results not in the repo]; the
OKF comparison ("0 vs 0.1") mentioned in notes has no artifact ["INFO MISSING"]. The clarification-loop test file
currently fails to load.

### 6.2 Limitations

| # | Limitation | Impact | Fix direction |
|---|---|---|---|
| C1 | `CONTRACT_LLM_REDACTION` defaults to off | Contract requests reach the contract LLM with real names/addresses | Turn on by default after testing |
| C2 | Poisoned RAG corpus defended only by a fixed allowlisted corpus and prompt rules | A tampered index could bias generation | Signed corpus snapshots; hash-check chunks |
| C3 | Code comments say pasted user code is never sent to an LLM, but `analyze.ts`/`intent.ts` send a compacted source for intent checking | Documentation/behaviour mismatch (privacy) | Either send ABI-only summaries or fix the comments and disclose |
| C4 | `bge` query prefix ("Instruct: None") bug in the embedder | Slightly worse retrieval | Use the correct query instruction |
| C5 | `vm.deal` is effectively allowed in blind tests | Tests can fabricate balances | Restrict to setup |
| C6 | Mutation testing capped at 20 mutants | Partial coverage | Raise cap when compute allows |
| C7 | Evaluation small and not reproducible from raw outputs | Weak evidence | Re-run with stored outputs |
| C8 | Earlier versions over-asked clarifications and had a too-strict mapping gate (see failure analysis) | UX | Leftovers-first routing (current) |
