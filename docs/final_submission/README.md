# Sanctum AI · End-term laptop report

**Team 0000 · Ethereum Foundation problem statement · Inter IIT Tech Meet 15.0**

Sanctum AI lets a user read Ethereum state, prepare a payment or contract action from natural language, review the proposed effects, and sign in their own wallet. The access layer runs between the model and the wallet. It checks incoming text, resolves sensitive values inside the host, constructs unsigned transactions, evaluates policy, and simulates the candidate before the wallet receives it. The manual wallet path and the optional Autopay delegation have different signing models.

The implementation described here is the laptop checkout at source revision `256fdb0`. Results identify their original run or source where available. `["INFO MISSING"]` marks evidence required for a claim that could not be established from the supplied material or checkout. The supplied Word dossier and architecture figures informed the report. The [problem statement](../Ethereum_Foundation.md) and [end-term guidelines](../Submission.md) set the deliverables.

## Report map

| Document | Coverage |
|---|---|
| [Component and authority overview](components.md) | Architecture, custody, information flows, external dependencies and PS evidence |
| [Input firewall and placeholder vault](01-input-firewall.md) | Canonicalisation, secret and entity detection, classifier comparison, privacy measurements |
| [Agent runtimes and orchestration](02-agent-orchestration.md) | Minimal and planned runtimes, clarification, reviewer, failure comparison |
| [MCP tools and Ethereum interaction](03-mcp-tools.md) | Scoped tool calls, exact arithmetic, external data and transaction construction |
| [Policy engine and transaction simulator](04-policy-and-simulation.md) | Spending controls, Anvil isolation, recovery, simulation evidence |
| [Laptop frontend, wallet and execution](05-frontend-wallet-execution.md) | Wallet sessions, signatures, claims, verification, Autopay |
| [Smart contract mode and Solidity retrieval](06-smart-contracts.md) | Standard and custom generation, verification, deployment and RAG evidence |
| [Test framework and evidence](07-testing-framework.md) | Test architecture, rubric coverage, harness validity and reproducibility |
| [Failure analysis](failure_analysis.md) | Observed failures, mechanisms, comparisons, fix status and remaining evidence |

## Set up the laptop build

The checked-in [Compose configuration](../../docker-compose.yml) and [launcher](../../start.sh) provide a containerised deployment using Docker Engine and Compose v2. From the source root run `./start.sh` on a Bash host. The source guide budgets about 12 GB free for the first Docker build. Open the browser UI on port 8080. nginx proxies the HTTP API and WebSocket to core. Core runs the firewall, agent, MCP and simulator. The RAG container handles custom contract generation. Compose uses key files in a secrets volume and separate data volumes. Preserve both if reusing encrypted state. The built-in model and RPC configuration must be usable on the host, and provider keys belong in local settings or local configuration. Populate the RAG service and index credentials only for custom contract generation. See the [source setup guide](../../README.md#setup-and-run-instructions).

Manual setup requires Node.js 22.9 or later, Python for the firewall (3.12 for the reference evaluation), a compatible browser wallet extension, Foundry Anvil, Tesseract and Poppler for OCR, and Chromium for the browser extraction fallback. npm dependencies are package-local. Use an OS credential store or configure the supported file-key backend. See the [core scripts](../../core/package.json), [firewall setup](../../input_firewall/README.md) and [RAG setup](../../fsm-scg/rag/README.md).

1. Create a Python virtual environment in `input_firewall/`, install the supported CPU PyTorch and the package, then provision the pinned Horizon and BERT checkpoints using the [firewall runbook](../../input_firewall/eval/RUNBOOK.md).
2. Install npm dependencies in `agents/openai-sdk/`, `core/` and `frontend/`. Configure the agent API endpoint, model and credential in a local agent environment file or the UI. Verify that the endpoint supports the selected protocol and function calling.
3. Configure core for the chosen test chain. Set `SIMULATOR_ENABLED=true`, `SIMULATOR_CHAIN_ID` and `SIMULATOR_FORK_URL` to the matching chain, configure the chain RPC for reads and receipt checks, and set the allowed frontend origin and SIWE domain. Point `FIREWALL_PYTHON_BIN` to the virtual environment's interpreter. Keep Autopay off for the manual wallet flow.
4. Start core with `npm run http:minimal` or `npm run http:planned` from `core/`. From `frontend/` run `npm run dev` and connect to the local UI (normally port 5173). Check core readiness at `/health/ready`. Use a test wallet and synthetic contacts. Ensure the frontend, RPC, simulator and wallet all select the same chain.
5. Run a read and a prepare-only transfer first. In the send path, record the reviewed proposal, app authorization, wallet confirmation and mined transaction as different events.

See the [core environment template](../../core/.env.example), [agent environment template](../../agents/openai-sdk/.env.example) and [frontend environment template](../../frontend/.env.example) for names and defaults. Keep populated environment files and wallet secrets outside the submission. The configured demo model identifier, endpoint, pinned fork block and browser wallet version for the final recording are `["INFO MISSING"]`.

## Resource usage and repeatability

| Scope | Measured or configured | Reproduction note |
|---|---|---|
| Firewall | Intel i5-13420H, 16 GB, CPU only. Under 1 KB USER median 62.6 ms, p95 107.2 ms, peak 1,974 MB in the recorded final evaluation | Runbook budgets about 6 GB of disk for environment, models and outputs. About 1.5 hours for final configuration and 6–8 hours for the full comparison |
| Simulator | Default capacity four private forks, bounded slot wait and session lifetime. Supplied live recovery suite 19/19 and about 6.65 s for the suite | This measures the suite, including setup. Per-session peak RAM, CPU and matched recovery latency `["INFO MISSING"]` |
| Agent runtimes | Explicit model turn and token budgets, planned workflow and planner-specific ceilings. Historical reports include individual budget failures | Matched model latency, token-cost totals and per-request resource distributions `["INFO MISSING"]` |
| Smart contract pipeline | Historical handover estimates about 1–2 hours for the full Golden 10 custom-generation run | Current custom-generation latency, peak RAM and API cost `["INFO MISSING"]` |
| Laptop stack | Local Node, Python, browser, optional OCR/Chromium, Anvil, with RAG separate | Peak combined RAM, working-set disk after installation, and cold-start timings for the final demo setup `["INFO MISSING"]` |

## Demo and packaging record

For a synthetic test payment, capture the four evidence points as a single timeline.

| Point | Evidence to show |
|---|---|
| Model proposal | Masked prompt, clarification, tool calls and the exact action reconstructed in the host |
| Authorization | Read-only or prepare-only outcome first, then a separate send request, simulation result, eligible steps and user confirmation or rejection |
| Signature and broadcast | Wallet account and chain, transaction fields as shown by the wallet, hash and matched on-chain receipt. A SIWE signature is a separate, off-chain authentication event |
| Information disclosure | Sanitized model exchange, service categories and outbound field inventory, redacted logs and public transaction fields |

A useful demo sequence is a balance read, an ambiguous transfer that asks for clarification, a prepared transfer with no signature, a separately approved test payment, and a blocked external-content import. Include a declined wallet confirmation and show the final status with its evidence. The actual coordinated demo trace and video are `["INFO MISSING"]`.

| Target in the private submission repository | Current laptop report material |
|---|---|
| `docs/README.md`, `docs/components.md`, `docs/failure_analysis.md` | These three files plus the linked component reports in this folder. Adjust relative source links when placing code under `source/` |
| `source/`, `tests/`, `tests/results.json` (or CSV/Markdown) | Source and runnable suites are in the checkout. See the [test report](07-testing-framework.md) for available machine artifacts and the incomplete paired end-to-end archive |
| `demo/0000_demo.mp4` or `.webm` | Final recording `["INFO MISSING"]` |
| `diagram/0000_architecture.svg` or `.pdf` and `diagram/source/` | Editable Mermaid overview in [components.md](components.md), repository architecture sketches and supplied figures. Final formatted architecture export `["INFO MISSING"]` |
