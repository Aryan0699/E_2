# Solidity RAG service (custom contracts)

The service behind Smart Contract Mode's **custom** contracts. Core sends it a structured request (the user's
requirements, already extracted and checked); it retrieves relevant Solidity and OpenZeppelin context, generates a
contract with the user's own model, compiles it, repairs it, runs a static and Slither security scan, and generates
and runs Foundry tests. Core shows the result for review; nothing is deployed or signed here.

It is an isolated Python project with its own lockfile (`uv.lock`) and virtual environment. In the Docker setup it
runs as the `rag` container; see the root [README](../../README.md).

## How it works

| Step | Module | What happens |
|---|---|---|
| Corpus | `scripts/fetch_pilot_corpus.py`, `configs/corpus.yaml` | Downloads pinned sources: Solidity 0.8.28 docs, EIPs, OpenZeppelin docs and source |
| Chunking | `scripts/ingest.py`, `solidity_rag/ingestion.py`, `solidity_ast.py` | `.sol` files are split along the Tree-sitter syntax tree (one function, modifier, event, … per chunk, with contract context); documentation into heading-aware windows |
| Index | `service.py` (`POST /index/build`), `solidity_rag/vector_store.py` | Embeds the chunks with `BAAI/bge-base-en-v1.5` (768-d) into the **user's own** Pinecone index, built when they save a Pinecone key |
| Retrieval | `solidity_rag/retrieval.py`, `configs/retrieval.yaml` | Dense (Pinecone) and BM25 candidates fused with Reciprocal Rank Fusion (k = 60), top 5, 6,000-token context budget. Without a Pinecone key, generation runs without retrieved context |
| Job | `solidity_rag/contract_job.py`, `generation.py`, `bindings.py` | Generates the contract from the request and the retrieved context |
| Checks | `repair.py`, `oz.py`, `static_rules.py`, `spec_tests.py` | Compiles with the pinned `solc` 0.8.28 against OpenZeppelin 5.7.0, repairs compile errors, scans (static rules + Slither), generates and runs Foundry tests from the requirements |

Only imports from the two pinned OpenZeppelin packages are allowed in generated code.

## API

Every request needs the header `X-RAG-Token` (the shared service token). The user's keys are sent by core per
request as headers (`X-Model-Key`, `X-Model-Base-Url`, `X-Model-Name`, `X-Pinecone-Key`), held in memory for that
one job or index build, and never written to disk or logged.

| Method and path | Purpose |
|---|---|
| `POST /jobs` | Start a contract job: `{job_id, chain_id, evm_version, request_text, spec, extracted}` → `202` |
| `GET /jobs/<id>` | Job status, stage, failure and result |
| `POST /scan` | Deterministic security scan of user-supplied source (no LLM; nothing generated or stored) |
| `POST /index/build` | Embed the chunked corpus into the caller's Pinecone index |
| `GET /index/status` | Corpus and index state |
| `GET /health` | Liveness, corpus and index state |

## Running with Docker (recommended)

Nothing to set up: `./start.sh` from the repository root builds and starts this service with the rest of the app.
On first start the container fetches and chunks the corpus (no key needed); the Pinecone index is built later, when
a user saves a Pinecone key in **Settings → Developer → API keys**. The image bakes in the embedding model,
`solc` 0.8.28, OpenZeppelin 5.7.0, Slither and `forge`.

## Running locally

Requires Python 3.11 or 3.12 and [uv](https://docs.astral.sh/uv/). Run from `fsm-scg/rag/`.

```bash
uv sync --group test
cp .env.example .env            # optional: PINECONE_API_KEY for local experiments only

# Corpus (once)
uv run python -m scripts.fetch_pilot_corpus
uv run python -m scripts.ingest --config configs/corpus.yaml

# Start the service (core must use the same token: RAG_SERVICE_TOKEN in core/.env)
RAG_SERVICE_TOKEN=<random-token> uv run python service.py   # listens on 127.0.0.1:8765
```

Optional: `uv run python -m scripts.build_index --config configs/retrieval.yaml --rebuild` builds the Pinecone index
from the command line instead of through the app.

**Tools.** The service looks for project-local tools under `tools/` (`tools/solc-0.8.28/solc`,
`tools/slither-env/bin/slither`, `tools/foundry/forge`; `.exe` and `Scripts/` on Windows) and uses `forge` from
`PATH` if present. Override any of them with `RAG_SOLC_BIN`, `RAG_SLITHER_BIN` or `RAG_FORGE_BIN`. Without Slither the
security scan reports only the static rules; without `forge`, generated tests cannot run (reported as `forge unavailable`).

OpenZeppelin sources are read from `../../core/node_modules` (installed by `npm install` in `core/`), or from
`OZ_NODE_MODULES`.

### Environment

| Variable | Default | Purpose |
|---|---|---|
| `RAG_SERVICE_TOKEN` | — (required) | Shared token; core sends it as `X-RAG-Token` |
| `RAG_SERVICE_HOST` / `RAG_SERVICE_PORT` | `127.0.0.1` / `8765` | Listen address. A non-loopback host also needs `RAG_SERVICE_ALLOW_NETWORK=1` (as in Docker's private network) |
| `RAG_JOBS_DIR` | `artifacts/service_jobs` | Per-job working folders |
| `RAG_SOLC_BIN`, `RAG_SLITHER_BIN`, `RAG_FORGE_BIN` | project-local `tools/` | Tool locations |
| `OZ_NODE_MODULES` | `../../core/node_modules` | OpenZeppelin sources |
| `PINECONE_API_KEY`, `CONTRACT_LLM_MODEL` | — | Fallbacks for local experiments only; in the app each user's own keys are used |

## Tests

```bash
uv run pytest
```

36 tests pass and 3 are skipped when `forge` is not installed. The tests compile real
contracts, so they need the pinned `solc` in `tools/solc-0.8.28/` or `RAG_SOLC_BIN`.

## Files

| Path | Contents |
|---|---|
| `service.py` | HTTP service (standard library only) |
| `solidity_rag/` | Retrieval, generation, repair, security scan and test generation |
| `solidity_rag/foundry/Test.sol` | Self-contained test base used for generated Foundry tests |
| `configs/corpus.yaml` | Corpus sources, pinned versions and licences |
| `configs/retrieval.yaml` | Embedding model, Pinecone index and retrieval settings |
| `configs/experiments.yaml` | Generator defaults (temperature, token budget, repair rounds) used by jobs |
| `scripts/` | Corpus download, chunking and index build |
| `tests/` | Unit tests |
