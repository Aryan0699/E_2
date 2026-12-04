# Solidity contract generation service

Python service used by core to retrieve Solidity reference material, generate custom
contracts, compile and repair them, and run static checks and Foundry tests.
The service never signs or broadcasts transactions.

## Local setup

Run commands from `fsm-scg/rag`:

```sh
uv sync --group test
cp .env.example .env
```

Use this project's `.venv`; the parent `fsm-scg/.venv` is not needed.
`service.py` loads `rag/.env`, then `core/.env`, without overriding existing environment values.
Set `RAG_SERVICE_TOKEN` to the same value used by core. Core supplies each user's
model and Pinecone credentials per request; `CONTRACT_LLM_*` and `PINECONE_API_KEY`
are optional shared fallbacks. Never commit credentials.

Install Solidity 0.8.28, Slither and Forge before starting the service.
Tool discovery uses explicit overrides first, bundled executables second, and PATH last:

| Tool | Override | Bundled location |
| --- | --- | --- |
| Solidity compiler | `RAG_SOLC_BIN` | `tools/solc-0.8.28/solc` or `solc.exe` on Windows |
| Slither | `RAG_SLITHER_BIN` | `tools/slither-env/bin/slither` or `Scripts/slither.exe` on Windows; also the active Python environment |
| Forge | `RAG_FORGE_BIN` | `tools/foundry/forge` or `forge.exe` on Windows |

Use compiler version 0.8.28 to match the generated Solidity pragma. Docker supplies
its own tool paths and environments through `docker/rag.Dockerfile`.

## Corpus and retrieval

```sh
uv run python -m scripts.fetch_pilot_corpus
uv run python -m scripts.ingest --config configs/corpus.yaml
```

Solidity files are chunked with Tree-sitter; HTML and PDF references are also supported.
The current `configs/retrieval.yaml` selects `BAAI/bge-base-en-v1.5`, 768-dimensional
embeddings, Pinecone cosine search, and BM25/RRF hybrid retrieval.
The service always loads this configuration; `retrieval.local.yaml` is not selected automatically.

Users can build their index through Settings in the app. For a manual build with
`PINECONE_API_KEY` configured:

```sh
uv run python -m scripts.build_index --config configs/retrieval.yaml --rebuild
```

Model downloads and Pinecone indexing require network access. Docker includes the
embedding model and builds the corpus on first startup. An unavailable index or
retrieval failure currently leaves generation without retrieved context.

## Run

```sh
uv run python service.py
```

The default listener is `127.0.0.1:8765`. Every endpoint requires `X-RAG-Token`.
Listening on a non-loopback address also requires `RAG_SERVICE_ALLOW_NETWORK=1`.
Docker configures this for its private network.

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | Worker health, corpus and index status |
| `POST /jobs` | Queue a custom-contract generation job |
| `GET /jobs/<id>` | Read a job's status and result |
| `POST /scan` | Run deterministic checks on supplied Solidity |
| `POST /index/build` | Build an index with the supplied `X-Pinecone-Key` |
| `GET /index/status` | Inspect index readiness and optional ownership match |

Generation settings live in `configs/experiments.yaml` under `generator`.
Contract jobs use requirement mappings, compilation/repair, static rules, Slither,
Foundry tests and mutation checks. `CONTRACT_REVIEW_MODE=gate` rejects invalid
mappings; `tests` reports those issues and lets test/audit checks decide.
Passing these checks is not a guarantee that generated code is safe.

Job results and diagnostics are stored in `artifacts/service_jobs` by default
(`RAG_JOBS_DIR` overrides it). Provider failure diagnostics contain fixed error codes
and HTTP status codes, never raw provider error messages. Job credentials stay in memory.

## Verification and historical material

```sh
uv run --group test python -m pytest tests -q
```

Tests use fake model/retrieval responses. Compiler-backed checks need the installed
Solidity compiler; Forge-dependent checks skip when Forge is unavailable.

`RESULTS.md` contains historical, transcribed experiment results; the original run
artifacts are absent. It does not describe current service verification.
`scripts/intent_validation.py` is an optional offline evaluator for existing experiment
artifacts and an externally supplied cases CSV. It is not part of service startup.
The old FSM experiment runner and its supporting module/configuration were removed.
