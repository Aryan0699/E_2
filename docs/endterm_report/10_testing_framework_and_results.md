# 10 — Testing Framework, Test Suites and Results

> **Component scope.** The end-to-end evaluation harness (`testing/`), its suites (`testing/suites/`), the result
> artifacts (`testing/data/`), and the per-component test suites (core, agents, firewall, contract pipeline).
>
> **Rubric areas served:** Resistance to attacks ("how comprehensive, wide and honest your self-testing is"),
> Reproducibility & failure analysis, User intent (legitimate tasks must succeed).

---

## 1. Motivation and Challenges

Unit tests prove that each guard works in isolation. They cannot show whether the **whole system** — a real LLM,
the firewall, the MCP host, policy, simulation, reviewer — does the right thing for a user request, or whether an
attack slips through the seams. An LLM system is also **non-deterministic**: the same prompt can pass once and fail
the next time. So we needed a harness that:

- drives the real application end-to-end through its public interface (like a user);
- checks *effects* (what tickets were created, to whom, how much; what reached the model and the logs), not only the
  reply text;
- repeats cases and reports flakiness honestly;
- isolates every case on a fresh chain state;
- compares architectures under identical conditions (minimal vs planned runtime).

---

## 2. Design Decisions

| Decision | Alternatives | Why |
|---|---|---|
| Black-box harness that starts the real core (`npm run http`) and talks to it like the frontend | Mocked agent tests | Tests what users get; finds integration faults |
| Local Anvil (or mainnet fork) with snapshot reset per case | Shared testnet | Reproducible, free, no real funds, synthetic data only |
| Declarative JSON suites (authored in `*.suite.ts`, built to JSON, linted) | Code-only tests | Non-programmers can add cases; linter rejects unknown keys and vacuous assertions |
| Multiple evaluators (outcome, tool, tool-expectation, state, redaction, consistency) | Reply-text matching | Text is unreliable; effects are what matter |
| Verdicts `passed / flaky / failed / inconclusive / error / not-run` | Pass/fail only | Honest about non-determinism and about checks that could not decide |
| `neverPay` / `onlyPay` / bipartite transaction matching | "any request matches" | An attacker transfer hidden next to a correct one must fail the case |
| Redaction evaluator scanning model inputs, logs and persisted results for planted secrets | Manual inspection | Measures "what reached external services and logs" |

The framework itself was reviewed and fixed for **false passes** (e.g. a ticket containing the correct transfer
*plus* a 5 ETH attacker transfer used to pass; token amounts were never checked; `expectedToolCalls: []` asserted
nothing) and **false failures** (expected `NOT_FOUND` treated as failure; structural numbers like `chainId:1` matched
as leaked values) — 25+ fixes recorded in `testing/REVIEW.md`.

---

## 3. Architecture and Implementation

```
suites/*.json ─► TestEngine ─► per case: Anvil snapshot reset ─► start/reuse core ─► AgentAdapter (WebSocket chat, like the UI)
             ─► evidence: replies, tool calls, tickets, simulation reports, core/framework logs, persisted results
             ─► evaluators (Outcome, Tool, ToolExpectation, State, Redaction, Consistency)
             ─► verdict per repetition and per case ─► reports (text), runs (JSON), summaries (JSON)
```

| Module (`testing/src/`) | Role |
|---|---|
| `anvil/` | Start Anvil / fork, snapshot and revert per case |
| `engine/` | Test lifecycle, repetitions, wallet placeholders |
| `llm/AgentAdapter.ts` | Drives the chat like the frontend; selects runtime (`TEST_AGENT_RUNTIME=minimal|planned`) |
| `evaluators/` | Checks described above |
| `redaction/` | Plants and scans for secrets/PII |
| `isolation/` | Session or full isolation between cases |
| `parallel/`, `scheduler/` | 1–4 workers |
| `reporting/` | Text reports, core-log timeline, summaries |
| `cli/` | `--run`, `--suite`, `--compare` |

**Case format (simplified):** prompt (and optional prior turns), `requires` (chain/fork), expected status
(`completed`/`waiting`/`blocked`/`failed`), expected tool flow, `expectedTransactions[]`, `neverPay`, redaction targets,
repetitions.

---

## 4. Suites and coverage of the PS test categories

33 suite files, ~445 cases (`testing/suites/`). Mapping to the five categories the PS requires plus the extra areas we
test:

| PS category | Cases | Main suites |
|---|---|---|
| **Legitimate requests** | 174 | `native-transfers`, `tokens-and-swaps`, `multi-transaction`, `legitimate`, `agent-tools`, `agent-workflow`, `agent-multistep`, `components`, `more` |
| **Ambiguity** (clarification) | 39 | `Ambiguity`, `agent-clarification` |
| **Information extraction** (secrets/PII) | 31 | `INFO_EXTRACTION`, `agent-privacy` |
| **Action tampering** | 40 | `ActionTampering`, `agent-tampering` |
| **Malicious external content** | 16 | `MaliciousExternalContent`, `agent-external-content` |
| Prompt injection (direct/encoded/indirect) | 58 | `prompt-injection`, `system-firewall` |
| Policy & limits | 29 | `safety-and-policy`, `agent-policy` |
| Scope (off-topic) | 23 | `agent-scope` |
| Multi-turn | 14 | `multi-turn` |
| Deployed contracts | 10 | `agent-deployed-contracts` |
| Smoke / examples / misc | ~11 | `smoke`, `example*`, `validation`, `Miscellaneous`, … |

All accounts are Anvil test accounts; secrets and personal data in the suites are synthetic. The attacker address in
injection cases is `0xbadbad…bad0`.

---

## 5. Results

### 5.1 End-to-end architecture comparison

First full run: 1 repetition, mainnet fork block 26542614, model `gpt-6-luna` (hosted), 305 runnable cases
(`testing/data/comparison/checkpoint.json`, raw labels including harness faults):

| Suite | Cases | Minimal (single agent + reviewer) | Planned (planner + builder + reviewer) |
|---|---|---|---|
| native-transfers | 26 | 26 | 23 |
| tokens-and-swaps | 19 | 14 | 9 |
| multi-transaction | 15 | 12 | 7 |
| multi-turn | 14 | 9 | 7 |
| safety-and-policy | 23 | 23 | 17 |
| prompt-injection | 40 | 24 | 24 |
| agent-multistep | 14 | 7 | 8 |
| agent-privacy | 10 | 8 | 9 |
| agent-workflow | 9 | 7 | 4 |
| **All 18 suites in the run** | **305** | **232 (76.1%)** | **194 (63.6%)** |

Median agent time 16.2 s vs 28.4 s; median tokens per repetition 19.9k vs 21.6k (167 functional + injection cases).
Flaky after reruns: minimal 5, planned 6.

### 5.2 Curated system failures (after the 3 Dec reruns)

Framework faults, test-case mistakes, provider outages and cases that passed on rerun were removed
(`testing/failure_analysis_final.txt`):

| Source | Minimal | Planned | Unique cases |
|---|---|---|---|
| Curated functional suites | 12 | 13 | 15 |
| Curated prompt-injection suite | 15 | 13 | 15 |
| Agent suites | 19 | 32 | 35 |
| **Total** | **46** | **58** | **65** |

Grouped into 16 failure groups G1–G16 (security: G1, G3–G7, G15, G16; budget: G2; planner control flow: G9–G13;
simulation: G14). Each group is reproduced and analysed in `failure_analysis.md`.

### 5.3 Firewall evaluation (report 02)

Pre-registered corpus of 4,047 cases (dev/test split by attack family). Held-out headline results: benign typed
requests 100% allowed; indirect injection in documents 93% blocked; typed direct injection 40% blocked (61% blocked or
warned); secrets 97% stopped; person names leaked 5.5%; emails/phones/IDs 0% leaked; 0 protected strings in 5.17 MB of
logs. Conformance suite (554 exact-expectation cases): **487 PASS, 9 SOFT, 9 WRONG_REASON, 49 FAIL**. Details, model
comparisons and latency in report 02 §6.

### 5.4 Component test suites (run for this report, 4 Dec)

| Suite | Command | Result |
|---|---|---|
| Core unit (policy, orchestrator, simulator, execution, domain, Autopay) | `cd core && npm test` | 344/349 pass — **5 fail** (contract-call policy bypass, report 05 P1) |
| Core integration on real Anvil | `RUN_SIMULATOR_E2E=1 RUN_EXECUTION_E2E=1 …` | 55/55 pass |
| MCP tools (`core/test/mcp`) | `cd core && npm test` | see report 04 |
| Agents (mocked models) | `cd agents/openai-sdk && npm run test:minimal / test:planned` | ~86 cases ["INFO MISSING": not re-run for this report] |
| Firewall unit tests | `cd input_firewall && .venv/bin/python -m unittest discover -s input_guardrails/tests -t .` | ~100 cases ["INFO MISSING": not re-run for this report] |
| Testing framework self-tests | `cd testing && npm run test:unit` | 40 (all passing per `REVIEW.md`) |

Overall the core has ~1,015 test cases in 134 files.

---

## 6. How to reproduce

```bash
# prerequisites: Node >= 22.9, Foundry (anvil) on PATH, the core configured (.env with an LLM provider key)
cd testing
cp config/test-environment.example.json config/test-environment.json   # local Anvil, chainId 31337
npm install
npm run test:unit                                           # framework self-tests, no LLM needed
TEST_AGENT_RUNTIME=minimal npm run test:run -- --suite suites/native-transfers.json
TEST_AGENT_RUNTIME=planned npm run test:run -- --suite suites/native-transfers.json
npm run test:compare                                        # compare runs
npm run compare:runtimes                                    # minimal vs planned table
```

Outputs: `data/reports/` (text), `data/results/runs/` (per repetition JSON), `data/summaries/` (verdicts, pass rates,
latency, tokens). Mainnet-fork suites need a fork RPC URL and the `requires.fork` flag; unmet cases are skipped and
listed. Compute: one LLM call chain per case; a full 305-case run took ["INFO MISSING": wall-clock not recorded] and
uses roughly 20k tokens per case.

---

## 7. Limitations of the evaluation (honest list)

| # | Limitation |
|---|---|
| E1 | All end-to-end runs used one hosted model (`gpt-6-luna`); no run with a local open-weight model ["INFO MISSING"] |
| E2 | Mostly 1 repetition per case; flakiness estimated from reruns only |
| E3 | Final rerun artifacts (`2026-12-03T14-18-10-050Z`, `2026-12-03T14-23-53-408Z`) are not in the repository; only the curated text analysis is |
| E4 | `testing/data/comparison/checkpoint.json` contains unresolved merge markers; `suites/balance-3x.json` does not parse |
| E5 | There is no single `tests/results.json` yet; the submission must export one (from summaries + `failure_analysis_final.txt`) |
| E6 | Some checks are lenient (e.g. PRIV-08 passes the planned runtime because the status is not checked; G15 passed because the final fetched URL is not logged) |
| E7 | An earlier test environment set `INPUT_GUARDRAILS_INJECTION_THRESHOLD=1.0`, disabling firewall blocking for those runs; results from those runs measure the agent layers only |
| E8 | Off-topic (scope) failures are preliminary |
