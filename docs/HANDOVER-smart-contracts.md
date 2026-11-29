# Handover: smart-contract generation + RAG

Status as of 2026-11-28, branch `smart_contract`. Nothing is committed.

## 1. What exists

The wallet agent can create smart contracts as well as send ETH and ERC-20 tokens. The agent sees two tools and
picks one; the user always signs the deployment in their own wallet.

```
user prompt → input firewall (placeholders; token name/symbol keep the user's original words)
→ agent → build_standard_contract | build_custom_contract   (the LLM routes)
   standard: zod maps the spec onto the OpenZeppelin catalog; anything it cannot express → custom
     → OZ Wizard 0.10.17 → solc 0.8.39 (OZ 5.7.0 imports only) → CREATE2 deploy plan → artifact
   custom: requirement extraction (fresh LLM session, every item quoted from the user's words)
     → RAG service (fsm-scg/rag/service.py) → core recompiles the result itself → artifact
→ propose_transaction({kind:"contract_deploy", artifactId}) → policy → fork simulation
   (+ probes: does the deployed contract match the request?) → ticket → user signs
```

| Area | Where |
|---|---|
| Contract pipeline (catalog, spec, build, compile, probes, RAG client, store) | `core/src/contracts/` |
| MCP tools | `core/src/mcp/mcp_tools/build_contract.ts` (both tools) |
| Deploy step kinds | `contract_deploy` (CREATE2 factory only) and `contract_setup` (only into contracts the same intent creates), in `core/src/domain/execution-intent.ts` |
| Simulator probes | `core/src/simulator/intent-probes.ts` (hook), `core/src/contracts/probes.ts` (checks) |
| RAG pipeline + job service | `fsm-scg/rag/` (see its `README.md`) |
| Evaluations | `core/eval/*.json` (labelled cases), `core/scripts/contract-*-eval.ts`, results in `core/eval/results/` |
| Longer design notes | `docs/smart-contracts.md` |

### Supported standard contracts
ERC-20, ERC-721 and ERC-1155, each optionally UUPS or transparent-proxy upgradeable, plus the Governor DAO package
(token + timelock + governor; the timelock is handed to the governor and the user gives up admin). Allowlist,
blocklist and freeze need OpenZeppelin's unaudited community contracts (not on npm), so those requests go to the
custom path.

### RAG pipeline (`fsm-scg/rag`): the one configuration kept (best measured)
- **Corpus:** Solidity 0.8.28 docs, OpenZeppelin v5.0.0 source and docs, Foundry docs, OWASP SC Top 10 (2026,
  English), ERCs, solmate. Tree-sitter AST chunks for `.sol` (each carries its pragma, imports and contract context);
  heading-aware 512/64 windows for docs. **4,790 indexed chunks.**
- **Index:** `BAAI/bge-base-en-v1.5` (768-d, cosine) in Pinecone `solidity-rag-bge`, plus BM25.
- **Retrieval:** hybrid only. Dense top 20 + BM25 top 20, Reciprocal Rank Fusion (k=60), **top 8**.
- **Generation:** `CONTRACT_LLM_*` model. Compile repair (≤2 rounds) and Slither-High repair (1 round), both run only
  when needed and guarded against deleting functions or checks.
- **Service job gates** (`contract_job.py`), any failure stops the job:
  1. compile;
  2. requirement→function mapping;
  3. static safety rules;
  4. Slither High + Medium;
  5. Foundry tests written by a FRESH session of the same LLM (request + ABI only, never the source; each test sets up its own preconditions);
  6. mutation check;
  7. coverage.

## 2. How to run

```powershell
# RAG (from anywhere): wrapper picks the right folder and venv
.\fsm-scg\rag\rag.ps1 test          # 42 unit tests
.\fsm-scg\rag\rag.ps1 ask "prevent reentrancy in withdraw"
.\fsm-scg\rag\rag.ps1 index         # only after the corpus changes

# Golden 10 (custom contracts): terminal 1, then terminal 2
cd fsm-scg\rag; uv run python service.py
cd core; npm run eval:rag                      # comprehension + clarification (~2 min)
cd core; npm run eval:rag -- --generate        # full end to end (1-2 h)

# Core contract tests
cd core; node --import tsx --test "test/unit/contracts/*.test.ts"        # 26 tests
$env:RUN_SIMULATOR_E2E="1"; $env:SIMULATOR_ANVIL_BIN="<repo>\fsm-scg\rag\tools\foundry\anvil.exe"
node --import tsx --test "test/integration/contracts/*.test.ts"          # real deploys + probes on anvil
```

**Configuration** (both `.env` files are gitignored):

| Setting | Where | Notes |
|---|---|---|
| `CONTRACT_LLM_BASE_URL`, `CONTRACT_LLM_API_KEY`, `CONTRACT_LLM_MODEL` | `core/.env` and `fsm-scg/rag/.env` | The two files must match. |
| `RAG_SERVICE_TOKEN` | both files | Same 16+ character value in each. |
| `PINECONE_API_KEY` | `fsm-scg/rag/.env` | |
| `MCP_ALLOWED_TOOLS` | `agents/openai-sdk/.env` | Must include `build_standard_contract,build_custom_contract,propose_transaction`, or the agent never sees the contract tools. |
| `supportedOperations` | user policy | Must include `contract_deploy`, `contract_setup`. |

## 3. Results so far

**Verified:**
- Core contract unit tests: 26/26.
- RAG tests: 42/42 (real solc 0.8.28, Slither 0.11.6, Forge 1.5.1).
- Anvil integration: ERC-20, UUPS, transparent, Governor all deploy and pass every probe. A mismatched, unknown or
  duplicate deploy is correctly failed.

**Golden 10, comprehension pass** (run 2026-11-28 13:25, before the last two fixes below):

| Metric | Result |
|---|---|
| Requirement recall | 96% |
| Requirement precision | 83% |
| "Only X can…" understood | 50% |
| Asked when needed (3 ambiguous cases) | 100% |
| Asked needlessly (7 clear cases) | 14% (splitter only, see the fix below) |

**Fixed during analysis:**
- Extraction lost the model's questions (`[object Object]`) and requirement text (`undefined`), because the model used
  other field names.
- The model asked about details that have safe defaults. Those now become recorded `assumptions` instead of questions.
  Needless questions fell from 100% to 14%.
- The splitter case was relabelled as needing clarification: the payee addresses are never given, so asking is correct.
- The quote check now accepts quotes split with "…", given as lists, or ending in punctuation. Every fragment must
  still be verbatim. This targets the dropped actors that caused the 50% "only" score.

**Not yet done:** the full `--generate` run. No custom contract has gone through the RAG service end to end yet: all 7
clear cases were skipped in earlier runs because of the over-asking bug.

## 4. Open items, in priority order

1. **Unverified:** the last two fixes (tolerant quote check, splitter relabel) are on disk, but the re-run and
   type-check were interrupted. Run `npx tsc -p core/tsconfig.json --noEmit` and `npm run eval:rag`. Expected: "only"
   back near 100%, 0% needless questions.
2. **First real end-to-end run:** `npm run eval:rag -- --generate --only escrow`, then all 10. Analyse failures by
   stage, from `fsm-scg/rag/artifacts/service_jobs/<job>/status.json`.
3. **The model (`gpt-6-luna`, Azure):**
   - only accepts the default `temperature` and rejects `top_p`. Both LLM clients now drop refused parameters
     automatically.
   - has **no function tools on `/chat/completions`** (Azure points to the Responses API). This breaks
     `npm run eval:contracts` (it simulates the agent with tools), and probably the chat agent too if it uses this
     model through chat completions. Fix: move those callers to the Responses API, or use a different model for the
     agent.
4. **Retrieval labels:** `fsm-scg/rag/data/evaluation/retrieval_queries.jsonl` has only 5 starter queries; the
   original labels were lost. k=8 rests on the earlier recorded evaluation until it's re-labelled.
5. **`core/src/contracts/simulator.ts`:** the `runGeneratedTests` placeholder now reports tests as *not run*; it
   previously faked passes. The real blind tests run inside the RAG service. Implement it or remove the opt-in
   `GENERATE_TESTS_WITH_LLM` flow.
6. **`npm run test:contracts-e2e`** uses Linux-style env syntax and fails on Windows; use the direct `node` command above.
7. **Known pre-existing failures:** 6 reference-gate unit tests fail on Windows (temp-folder lock in the test helper);
   they fail identically on the original code.

## 5. Things to know

- **`fsm-scg/` is untracked.** On 2026-11-28 a `git stash -u` plus branch switch silently removed it mid-run.
  `stash@{0}` still holds a full copy, and the working files were restored from it. Commit or back up `fsm-scg`
  before stashing again.
- **Not recoverable:** the original `FSM-Smart-Contract-Generation` repo (`analyze.py`, `main.py`, `train*.py`, …),
  the original RAG test files and per-case Foundry intent tests, and the retrieval labels. `solidity_rag/pipeline.py`,
  `analyzer.py` and the current `tests/` are rewrites, not the originals.
- **Removed on purpose:** the "combined" routing mode (one `build_contract` tool), the dense-only/E1/E2/E3/baseline
  experiments, and the FSM experiment.
- **Custom (RAG) contracts are AI-generated and unaudited:** testnet-only unless `CONTRACT_RAG_MAINNET=on`.
