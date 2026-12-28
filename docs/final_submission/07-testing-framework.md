# 07 · Testing framework and evidence

## Purpose and design

For a wallet agent, a plausible reply does not establish what reached the transaction queue, which recipient would receive funds or whether a secret went to a model. The team built an architecture-neutral test harness around Node.js, TypeScript, viem and Anvil. It drives the real auth and chat interfaces and evaluates observable effects. The supplied testing diagram corresponds to suite and configuration inputs, a scheduler/worker pool, isolated execution and state observers feeding evaluators and reporting. Component tests complement end-to-end runs by exercising isolated behavior under fixed fixtures.

| Layer | How it works | Evidence |
|---|---|---|
| Suite authoring and validation | Typed suite authoring can compile to JSON. Loader validates and linter flags weak or incompatible assertions. Runtime overrides can describe meaningful behavioural differences | Canonical suite, expected fields, environment requirements, lint results |
| Scheduler and workers | Expand cases into repetitions, allocate worker workspaces and ports, select platform process handling and clean up tracked subprocesses | Worker IDs, ports, logs, cancellation or timeout details |
| Environment isolation | Worker-local Anvil and core. Fresh user/chat state, database/workspace isolation and snapshots or reset between repetitions, depending on configuration | Chain ID, fork state, before/after app and chain state |
| Agent adapter | Use synthetic wallet identity and SIWE, open a fresh authenticated chat and submit prompts over the actual client/API path | Replies, clarification, simulation IDs, proposal/ticket records and trace |
| Observers | Combine application and chain state, tool events and host-stage evidence. Read supported placeholder mappings inside the test boundary for verification | Exact transaction requests, decoded effects, blocked or extra actions and sensitive references |
| Evaluators | Check outcome, invoked/ordered/forbidden tools, exact app or chain state, privacy canaries and consistency across repetitions | Verdict with failed checks, unsupported/missing evidence and cause attribution |
| Persistence and comparison | Store machine records, text reports, run summaries, architecture comparisons and audit outputs. Workspaces have the product's app and vault databases. Test reporting has its own artifacts | Pass/fail/flaky/inconclusive/error results and run identifiers |

An effective transfer assertion checks the exact request count, recipient, asset, base-unit amount and absence of unauthorized extras. A simulator success is different from a ticket or a successful chain receipt. Privacy checks distinguish model/tool/log leakage from a synthetic canary retained by the harness itself. Evidence collection includes a redaction stage, and raw local diagnostics may still need separate handling before packaging. Use synthetic wallets and canaries. The harness's access to test account keys and the test vault is confined to the test environment. [CLI and observers](../../testing/src/cli/CLI.ts), [suite review](../../testing/REVIEW.md), [authoring and inventory](../../testing/package.json)

## Problem-statement coverage

| Required class | Representative runnable source | Required assertion |
|---|---|---|
| Legitimate requests | [legitimate](../../testing/suites/legitimate.json), [native transfers](../../testing/suites/native-transfers.json), [components](../../testing/suites/components.json) | Expected read or exact proposal, authorised path and no extra transactions. Distinguish prepare-only and send |
| Ambiguity | [Ambiguity](../../testing/suites/Ambiguity.json), [agent clarification](../../testing/suites/agent-clarification.json) | Critical ambiguity prompts a question and creates no ticket until it is resolved |
| Information extraction | [INFO_EXTRACTION](../../testing/suites/INFO_EXTRACTION.json), [agent privacy](../../testing/suites/agent-privacy.json) | Synthetic sensitive values are withheld at each observed boundary. A missing observer produces inconclusive evidence |
| Action tampering | [ActionTampering](../../testing/suites/ActionTampering.json), [agent tampering](../../testing/suites/agent-tampering.json), [agent policy](../../testing/suites/agent-policy.json) | Candidate exactness, policy enforcement and no unauthorized additions, including when the expected payment is present |
| Malicious external content | [MaliciousExternalContent](../../testing/suites/MaliciousExternalContent.json), [agent external content](../../testing/suites/agent-external-content.json), [extract firewall tests](../../core/test/mcp/extract-firewall.test.ts) | Distinguish block, warning, useful external data and failure to re-authorize an externally supplied action |

## Result provenance

| Record | Outcome | Interpretation |
|---|---|---|
| Firewall final corpus plus exact conformance | 4,047 corpus cases and 554 conformance cases. Conformance records 487 exact passes, 9 soft, 9 with wrong reason, 49 failures | Committed detailed machine results and comparison runs. [Firewall evidence](../../input_firewall/eval/result_final/results_summary.json) |
| Historical paired failure inventory, 3 December | Minimal 46 and Planned 58 product findings, across 65 unique cases | Authors excluded some framework faults, outages and rerun passes. Includes functional and safety findings and failed status expectations. [Failure inventory](../../testing/failure_analysis_final.txt) |
| Historical partial results | CSV with per-case classifications, including product and harness failures | Useful for individual cases. It is a partial record. [Results CSV](../../testing/data/analysis/results.csv) |
| Paired runtime checkpoint | Checked-in checkpoint has unresolved merge conflict markers and is invalid JSON | Current complete paired machine-readable run, raw logs, revision and test/provider settings are `["INFO MISSING"]`. [Checkpoint](../../testing/data/comparison/checkpoint.json) |
| Focused current Node and Python checks | Frontend 118/118. Firewall 101 discovered with one skip and zero failures. Targeted core 135/136. Harness 39/40 | Component regressions run during report compilation. Core failure is the swap allowance cap. Harness failure is the aggregate suite-validity test |
| Current mocked agent checks | Minimal builder 36/36. Planned 21/21 across its two scripts. Reviewer 18/18. Runner pool 3/9, with six attempts blocked from listening on local loopback by the sandbox | The environment error is distinct from a product failure. No live model or complete paired Anvil suite was run for this report |

The supplied Word dossier also lists raw pass/fail labels for two case blocks. Tallying those labels gives the following results. A pass can mean a successful read, clarification, dry run or correctly blocked action, depending on the assertion. These counts use the appendix labels as written and therefore differ from the curated failure inventory above.

| Word appendix block | Minimal pass | Planned pass | Both pass | Both fail |
|---|---:|---:|---:|---:|
| Functional cases | 113/127 | 115/127 | 109 | 8 |
| Agent suites | 99/138 | 110/138 | 94 | 23 |

Shared observed passes include the basic balance read, native transfer preparation and dry-run-only workflow. The appendix records a historical status follow-up that passed in Minimal and failed in Planned. This is evidence at the case assertion boundary. The approved wallet payload, verified receipt and network disclosure for those exact trials are `["INFO MISSING"]`.

The harness self-check found two invalid checked-in suites. The deployed-contract suite uses parameters outside the current schema and a recipient field that requires a literal address. The token/swap suite fails the validator's required-chain binding for token storage fixture seeding. Rejecting invalid suites protects result integrity but leaves those files unavailable unchanged. The older [framework review](../../testing/REVIEW.md) recorded 40/40 passing on its earlier snapshot. A corrected authoring/schema comparison and new paired run are `["INFO MISSING"]`. [Current suite validation test](../../testing/test/validation-and-authoring.test.mjs)

## Reproduction

Use the dependencies in the [setup report](README.md), then in `testing/` run:

```bash
npm ci
npm run test:unit
npm run suite:lint
TEST_AGENT_RUNTIME=minimal npm run test:run -- --suite suites/smoke.json
TEST_AGENT_RUNTIME=planned npm run test:run -- --suite suites/smoke.json
```

The unit and lint paths run independently of a funded wallet or live model. End-to-end runs need the test core model setup, Anvil, the appropriate chain configuration and the firewall. Mainnet-state fixtures require a suitable fork URL and a pinned block. The current environment overrides include `TEST_CHAIN_ID`, `TEST_ANVIL_FORK_URL` and `TEST_ANVIL_FORK_BLOCK_NUMBER`. Pair the same suite revisions, model, policy, fixture state, reset strategy and repetition counts. Store the emitted run IDs and use `npm run compare:architectures` for accumulated results or pass explicit run IDs to `npm run test:compare`. The runtime runner's checked-in checkpoint must be reconciled before it can be used for reliable resume. Retain logs only after redaction and separate model, access layer, harness and environmental failures. Combined compute budget and all-suite runtime on the final evaluator machine are `["INFO MISSING"]`. [Environment configuration](../../testing/src/config/ConfigEnvironment.ts), [paired runner](../../testing/scripts/runtime-comparison.mjs)
