# Solidity RAG evaluation pipeline

This is an isolated `uv` project. It has two retrieval experiments only:

- **E1 / dense:** semantic nearest-neighbour retrieval using normalized Qwen3-Embedding-0.6B (1024-d) embeddings and cosine similarity in a Pinecone serverless index.
- **E2 / hybrid:** the same dense candidates fused with identifier-aware BM25 using Reciprocal Rank Fusion (RRF, `k=60`).

## 1. Install once

```powershell
cd rag
uv sync --group test
```

The lockfile and `.venv` belong only to `rag`; do not activate another project environment.

## 2. Build the syntax-aware corpus and index

```powershell
uv run python -m scripts.fetch_pilot_corpus
uv run python -m scripts.ingest --config configs/corpus.yaml
uv run python -m scripts.build_index --config configs/retrieval.yaml --rebuild
```

`.sol` files use Tree-sitter Solidity AST declaration chunks: a complete function, constructor, modifier, state variable, event, error, struct, enum, or contract declaration is one chunk. Each member retains the file preamble plus contract and inheritance metadata. Documentation retains heading-aware 512-word windows with 64-word overlap. The corpus includes version-pinned OpenZeppelin v5.0.0 source specifically to exercise AST chunking.

## 3. Measure retrieval first

True retrieval metrics require reviewed relevance labels in `data/evaluation/retrieval_queries.jsonl`. The evaluator reports at `k = 3, 5, 8, 10, 15`:

- Precision@k, Recall@k, MRR, nDCG@k
- essential-context recall, source recall, source diversity, duplicate-document rate
- dense, BM25, fusion, model-load latency

```powershell
uv run python -m scripts.evaluate_retrieval --mode dense --out artifacts\retrieval_E1.csv
uv run python -m scripts.evaluate_retrieval --mode hybrid --out artifacts\retrieval_E2.csv
```

`dataset.csv` can produce coverage diagnostics, but cannot produce valid Recall/MRR/nDCG without human gold chunk labels.

For the repository's 20 Solidity hard cases, run the local retrieval phase first:

```powershell
uv run python -m scripts.run_hard_cases --csv ..\dataset.csv --prefix hard20_v1
```

This writes one detailed and one aggregate diagnostic CSV for E1 and E2 under `artifacts/`. It does not make LLM calls. After reviewing those two summaries, explicitly opt into generation, compilation, and security analysis:

```powershell
uv run python -m scripts.run_hard_cases --csv ..\dataset.csv --prefix hard20_v1 --generate
```

## 4. Generate and verify only after retrieval is accepted

```powershell
$env:CONTRACT_LLM_API_KEY = "your-key"   # or leave unset: the service also reads core/.env
uv run python -m scripts.run_full_evaluation --cases data\evaluation\generation_cases.jsonl
```

Generation verifies JSON schema, grounded citations, compilation with project-local `solc`, then runs Slither only for compilable contracts. Generated Solidity is saved separately in `artifacts/generated_contracts/<run-id>/`; Slither JSON evidence is saved separately in `artifacts/security/<run-id>/`. `COMPLETED` security analysis means findings were recorded, not that the contract is safe. Unit, fuzz, and invariant results remain `NOT RUN` until independently authored Foundry tests are supplied.

For Windows-native solc, Forge, and Slither setup (no WSL):

```powershell
Set-ExecutionPolicy -Scope Process Bypass
.\scripts\setup_windows_tools.ps1
```
