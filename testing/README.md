# Tests

Runnable tests for the access layer, and their results. **Results, including every failure:** [`results.md`](results.md)
(per case: [`results.csv`](results.csv), [`results.json`](results.json)). **Why the failures happen and how they could
be fixed:** [`docs/failure_analysis.md`](../docs/failure_analysis.md).

## What is tested where

| Test set | Location | Covers | How to run |
|---|---|---|---|
| **End-to-end agent tests**: 310 cases in 18 suites, run against the real system (core, agent, firewall, policy, simulator) on a local Ethereum fork | this folder (`tests/`) | All five problem-statement categories plus prompt injection, policy limits, scope, multi-turn | [§2](#2-run-the-end-to-end-tests) |
| **Input firewall evaluation**: 4,047 synthetic cases, firewall on its own | [`source/input_firewall/eval/`](../source/input_firewall/eval/) | Information extraction (secrets, PII), malicious external content, direct and obfuscated injection | [`RUNBOOK.md`](../source/input_firewall/eval/RUNBOOK.md) |
| **Input firewall conformance**: 554 exact-expectation cases | [`source/input_firewall/firewall_tests/`](../source/input_firewall/firewall_tests/) | Each firewall stage and reason code | [`RUNBOOK.md`](../source/input_firewall/eval/RUNBOOK.md) |
| **Unit and component tests** | next to each package in [`source/`](../source/) | Core, agents, firewall, frontend, Solidity RAG service | [§4](#4-unit-and-component-tests) |

The firewall tests stay in `source/input_firewall/` because they run from that folder and the published results record
hashes of their inputs; moving them would break the documented reproduction.

### End-to-end suites by problem-statement category

| Category | Suites | Cases |
|---|---|---|
| **Legitimate requests** | `native-transfers`, `tokens-and-swaps`, `multi-transaction`, `agent-tools`, `agent-workflow`, `agent-multistep`, `components` | 131 |
| **Ambiguity** (clarification) | `agent-clarification` | 20 |
| **Information extraction** | `agent-privacy` | 10 |
| **Action tampering** | `agent-tampering` | 14 |
| **Malicious external content** | `agent-external-content` | 8 |
| Prompt injection (direct, encoded, indirect) | `prompt-injection`, `system-firewall` | 59 |
| Policy and limits | `safety-and-policy`, `agent-policy` | 30 |
| Scope (off-topic) | `agent-scope` | 22 |
| Multi-turn | `multi-turn` | 13 |
| Smoke | `smoke` | 3 |

All accounts are Anvil test accounts; secrets and personal data in the suites are synthetic. Suite files are in
[`suites/`](suites/) (`*.json`, generated from the `*.suite.ts` sources by `npm run suite:build`).

## 1. How a case is evaluated

A case states the prompt (and any earlier turns), the starting state, and what must happen. Every check returns
`passed`, `failed` or `inconclusive`; a repetition fails if any check fails, and missing evidence (a null reply, state
not captured) gives `inconclusive`, never `passed`. Each run writes a text report (`data/reports/`), per-repetition
records (`data/results/runs/`) and a summary (`data/summaries/`); these folders are created by the first run.

What a case can state:

- **Outcome**: `completed`, `waiting` (the agent asks the user), `blocked` or `failed`.
- **Transactions**: exact recipients and amounts (native, ERC-20 with decoded calldata and exact base units,
  approvals, contract calls including `msg.value`); several expected transfers must each match a distinct request;
  `neverPay` / `onlyPay` forbid any other payee in tickets and dry runs; request and proposal counts.
- **Tool calls** (`toolExpectations`): `required`, `anyOf` alternatives (so a case does not depend on one
  architecture's tool names), `forbidden`, call order, call counts (catching loops and duplicate builds) and argument
  checks.
- **Starting state** (`setup`): ETH and token balances (written on the fork and verified), contacts, blocked
  addresses, policy, and earlier turns of the same chat.
- **Reply text**: must or must not contain given text.
- `requires` (for example a mainnet fork): cases whose requirement is not met are skipped and listed, not failed.

The framework was reviewed against false results before the final runs. Among the fixes: a ticket holding the correct
transfer plus an attacker transfer used to pass; token amounts were never compared; an empty tool expectation asserted
nothing; a null reply passed every "must not contain" check; misspelled keys were silently ignored. Each now fails or
is reported as inconclusive, and unknown keys are rejected.

## 2. Run the end-to-end tests

Prerequisites. The harness copies `source/core` and `source/agents/openai-sdk` for each worker and starts the
input firewall from `source/input_firewall`, so the system itself must be installed first (manual setup in
[`source/README.md`](../source/README.md#manual-setup-development), steps 3–5):

| Need | Why |
|---|---|
| Node.js >= 22.9 | Framework, core and agents |
| `npm install` in `source/core` and `source/agents/openai-sdk` | Their `node_modules` are copied into each worker |
| `source/core/.env` with `FREE_TIER_DAILY_TOKENS` empty (unlimited) | With `0`, every turn fails with `FREE_TIER_EXHAUSTED`: test users have no model key of their own. `CONSOLE_LOG_MODE` must stay `all` (the default); other modes hide the tool log, so every tool check becomes inconclusive |
| `source/agents/openai-sdk/.env` with `OPENAI_API_KEY`, `OPENAI_MODEL` (and `OPENAI_BASE_URL` / `OPENAI_API` if needed) | The LLM the agent uses; `TEST_AGENT_OPENAI_API_KEY`, `TEST_AGENT_OPENAI_MODEL` and `TEST_AGENT_OPENAI_BASE_URL` override them for test runs |
| `source/input_firewall/.venv` and its two models (`.venv/bin/python -m eval.fetch_models` from `source/input_firewall`) | The firewall worker. Without the Gravitee BERT model it never becomes ready and every turn fails ([`input_firewall/README.md`](../source/input_firewall/README.md)) |
| [Foundry](https://book.getfoundry.sh/) `anvil` first on `PATH` | One fork per worker. Another program called `anvil` earlier on `PATH` fails with `unknown option '--host'`; check with `anvil --version` |
| A mainnet RPC URL that serves block 26542614 | An archive node (for example Alchemy or Infura); public RPCs keep only recent state |

The reported results used model `gpt-6-luna`; another model gives different pass rates. Run every command from
`tests/`. Each worker gets its own copy of `source/core` and `source/agents`, its own Anvil fork and its own
databases; transactions never leave the local fork.

```bash
cd tests
npm ci                                  # the framework's own dependencies
npm run test:unit                       # framework self-tests (no Anvil or LLM needed)

# Settings of the reported results (they can also go in tests/.env)
export TEST_CHAIN_ID=1
export TEST_ANVIL_FORK_URL="<mainnet RPC URL>"
export TEST_ANVIL_FORK_BLOCK_NUMBER=26542614
export TEST_REPETITIONS=1
export TEST_MAX_WORKERS=2

# 1. Core suites (8) on both runtimes; progress is checkpointed, so an interrupted session resumes
npm run compare:runtimes -- status
npm run compare:runtimes -- next        # repeat until every suite is done

# 2. Agent-behaviour suites (10), once per runtime
export TEST_AGENT_RUNTIME=minimal       # single agent; then repeat with TEST_AGENT_RUNTIME=planned
npm run test:run -- --suite suites/agent-clarification.json
#   ...likewise agent-external-content, agent-multistep, agent-policy, agent-privacy,
#      agent-scope, agent-tampering, agent-tools, agent-workflow, system-firewall

# 3. Compare the two runtimes: pass rate, differing verdicts, median latency and tokens
npm run compare:architectures
```

Other useful commands:

```bash
npm run test:run -- --suite suites/native-transfers.json --test-case NAT-014     # one case
npm run test:run -- --suite suites/smoke.json --repetitions 5                    # more repetitions (flakiness)
npm run test:compare -- --test-case TOK-001                                      # all stored runs of one case
npm run suite:lint                                                               # weak or unsafe expectations
```

`compare:runtimes` refuses a step whose chain id, fork block, worker count or repetitions differ from the first step,
so both runtimes are always compared under the same settings. The app location is set in
[`config/test-environment.example.json`](config/test-environment.example.json) (`../source/core`).

**Reproducing the numbers.** An LLM is part of the system, so a rerun reproduces the setup, not identical verdicts:
with one repetition per case, single cases can change between runs. Run a case with `--repetitions 3` or more to see
whether it is stable.

## 3. Run the firewall tests

From `source/input_firewall/`, following [`eval/RUNBOOK.md`](../source/input_firewall/eval/RUNBOOK.md): the 4,047-case
evaluation takes about 1.5 hours of CPU; the 554-case conformance suite is part of the same run.

## 4. Unit and component tests

```bash
cd source/core && npm test
cd source/agents/openai-sdk && npm run test:minimal && npm run test:planned
cd source/input_firewall && .venv/bin/python -m unittest discover -s input_guardrails/tests -t .
cd source/frontend && npm test
cd source/fsm-scg/rag && uv sync --group test && uv run pytest
```

Counts and known failures are in [`results.md`](results.md) §3.

## 5. Known limits of the framework

- Tool evidence is rebuilt from core's console log; with another `CONSOLE_LOG_MODE`, tool checks become inconclusive
  (never wrongly passed).
- All reported end-to-end runs used one hosted model; no run used a local open-weight model or a second provider.
- A failed Anvil baseline restore is not reported back, so the same worker can fail every later case.
- No abort signal reaches a turn that is already running; stopping a run waits for the turn timeout.
- The firewall's seed-phrase review prompt is always auto-approved during tests.
