# Experiment results: LLM baseline vs RAG

> **Provenance.** The original result files (run outputs, CSVs, logs) were deleted. These figures are transcribed
> from the experimenter's own record of the runs. They were **not** regenerated, and no number here was recomputed
> from raw outputs. Percentages in brackets were computed from the stated counts.

**Dataset:** 20 Solidity contract specifications (`Complex Dataset.xlsx`, cases SOL-L2-001 … SOL-L6-020). Each
specifies the contract, actors and permissions, state machine, invariants, positive/negative/boundary/adversarial
cases and expected behaviour.

**Generator (both experiments):** GPT-OSS-20B. The API key had a token limit, so the model was not used to full capacity.

---

## Experiment 1: Baseline (LLM only, no retrieval)

| Measure | Result |
|---|---|
| Cases attempted | 20 |
| Excluded (rate limit) | 2: SOL-L5-016, SOL-L6-017 |
| Cases counted | 18 |
| Compilation passed | 11 |
| Compilation failed | 7 |
| **Compilation accuracy** | **61.11%** (11/18) |
| **Intent validation** | **33%** |

---

## Experiment 2: Retrieval-augmented generation (RAG)

### Setup
| Component | Choice |
|---|---|
| Generator | GPT-OSS-20B (same as baseline) |
| Embedding model | `bge-base-en-v1.5` |
| Context corpus | Solidity documentation, OpenZeppelin template contracts, Foundry tests, OWASP |
| `.sol` parsing / chunking | Tree-sitter parsing; AST-based chunking (one complete declaration per chunk) |
| Contextual metadata | every Solidity chunk carries its `pragma`, imports and contract metadata |
| Markdown chunking | heading-aware window chunking |
| Vector store | Qdrant |
| Dense similarity | cosine |

Two retrieval variants:
- **E1, semantic (dense):** cosine similarity over `bge-base-en-v1.5` embeddings.
- **E2, hybrid:** dense + BM25, fused with Reciprocal Rank Fusion (RRF, k = 60). RRF combines the **ranks** from
  the two retrievers, not their raw cosine and BM25 scores. That matters because the two systems score on different
  scales, so adding the raw scores would let one dominate.

### Retrieval metrics (k = 3)
| Metric @3 | E1 Dense | E2 Hybrid |
|---|---|---|
| Precision | 0.333 | **0.667** |
| Recall | 0.333 | **0.667** |
| Essential-context recall | 0.000 | **1.000** |
| MRR | 1.000 | 1.000 |
| nDCG | 0.556 | **0.834** |

### Generation metrics
| Measure | E1 Dense | E2 Hybrid |
|---|---|---|
| Cases attempted | 20 | 20 |
| Provider/API failures | 3 | 3 |
| Schema-valid outputs | 14/17 (82.4%) | 15/17 (88.2%) |
| Compiled successfully | 10/17 (58.8%) | 9/17 (52.9%) |
| Slither analyses completed | 10/17 (58.8%) | 9/17 (52.9%) |

### Intent validation
| Measure | Result |
|---|---|
| **Intent validation (RAG)** | **77.77%** |

> The record gives a single RAG intent-validation figure and doesn't say whether it is E1, E2 or both combined.

---

## Comparison

| Measure | Baseline | RAG E1 (dense) | RAG E2 (hybrid) |
|---|---|---|---|
| Cases counted | 18 | 17 | 17 |
| Compilation | 61.11% | 58.8% | 52.9% |
| Intent validation | 33% | 77.77% (variant not recorded) | (see left) |

**Observations (from the numbers above only):**
- **Intent validation rose from 33% (baseline) to 77.77% with RAG.** This is the largest effect measured.
- **Hybrid retrieval beat dense on every retrieval metric at k=3 except MRR (tied at 1.000).** Essential-context
  recall went from 0.000 to 1.000, and nDCG from 0.556 to 0.834.
- **Better retrieval didn't raise compilation:** hybrid compiled 9/17 vs dense 10/17, a one-case difference.
  Compilation was roughly flat across all three setups (52.9%–61.1%). Retrieved context mainly improved whether
  the code expressed the intended behaviour, not whether it compiled.
- **Slither "completed" equals "compiled" in both variants**, because Slither only runs on code that compiles.
  "Completed" means findings were recorded, not that the contract is safe.

**Caveats:**
- The denominators differ: 18 for the baseline, 17 for RAG, after excluding different provider-failure cases.
- 20 cases is a small sample: one case is 5.6–5.9 percentage points.
- The retrieval metrics come from a small labelled query set, and the size isn't recorded.
- All runs used a token-limited key.
