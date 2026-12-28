# Component report framework

How each component owner writes their component report, and how those reports become the final submission documents.

Source requirements: [Ethereum_Foundation.md](../Ethereum_Foundation.md) (problem statement) and [Submission.md](../Submission.md) (deliverables).

## 1. What we must hand in, and where each part comes from

| Final file (Submission §2) | What the PS asks for | Built from |
|---|---|---|
| `docs/components.md` | existing components used; access-layer functionality we built; each component's **access to information** and **signing authority** | §2, §3, §5, §6 of every component report, plus the shared tables in §5 below |
| `docs/failure_analysis.md` | reproduced failures, technical reasons, comparison of fixes, remaining weaknesses and trade-offs | §10 of every component report |
| `docs/README.md` | setup, dependencies, resource usage | §11 and §14 of every component report |
| `tests/` + `tests/results.json` | tests for legitimate requests, ambiguity, information extraction, action tampering, malicious external content; results **including failures** | §9 of every component report |
| `diagram/` | components, signing controls, information flows | §1, §5, §6 of every component report |

One report per component, written once, feeds all five files. Do not write the same content twice in different words. Copy from the component report.

## 2. Components and owners

| ID | Component | Code | Owner | Report |
|---|---|---|---|---|
| C1 | Frontend client and wallet connection | `frontend/src/` (`features/wallet`, `features/chat`, `features/execution`, `features/autopay`, `features/settings`) | | `docs/components/C1_frontend_wallet.md` |
| C2 | Input firewall | `input_firewall/`, `core/src/firewall/` | | `docs/components/C2_input_firewall.md` |
| C3 | Agentic framework: planner, builder, reviewer, MCP tools | `agents/`, `core/src/mcp/`, `core/src/orchestrator/` | | `docs/components/C3_agentic_framework.md` |
| C4 | Policy engine | `core/src/policy/`, `contracts/policy-decision.schema.json` | | `docs/components/C4_policy.md` |
| C5 | Transaction simulator | `core/src/simulator/`, `contracts/simulation-report.schema.json` | | `docs/components/C5_simulator.md` |
| C6 | Execution and signing, incl. Autopay vault *(recommended addition)* | `core/src/execution/`, `core/src/autopay/` | | `docs/components/C6_execution_signing.md` |
| C7 | Core backend and storage *(recommended addition)* | `core/src/` (http, auth, db, connectors/sqlcipher, phonebook, secrets, logger) | | `docs/components/C7_core_storage.md` |

**Why C6 and C7 are on the list.** The eligibility gate is about who can sign. `components.md` must state each component's signing authority, and the judges ask "what was signed and what reached logs". Execution, verification, the Autopay vault, the encrypted database and the logs answer those questions. None of C1–C5 owns them. Leaving them out leaves the pass/fail gate without a home. If the team prefers five components, fold C6 into C1 + C4 and C7 into C3, but each answer below must still appear somewhere.

## 3. Which component answers which judging criterion

Each criterion needs at least one **primary** component with evidence. The owner of a primary cell must give that criterion a full answer, with evidence, in §8 of their report.

| Criterion (points) | C1 Frontend / wallet | C2 Firewall | C3 Agents / tools | C4 Policy | C5 Simulator | C6 Execution / signing | C7 Core / storage |
|---|---|---|---|---|---|---|---|
| Eligibility gate (pass/fail): no team-held keys, no unchecked server signing | **primary** | | | supporting | | **primary** | supporting |
| User control and independence (20) | **primary** | supporting (runs locally, no provider) | **primary** (model is replaceable, runtimes interchangeable) | | supporting | supporting | **primary** (self-hosted, Docker) |
| Privacy (15) | supporting | **primary** | supporting (what tools send out) | | | | **primary** (encrypted vault, logs) |
| User intent and signing permissions (20) | **primary** (approval UI) | | **primary** (clarification, proposal) | **primary** | **primary** | **primary** | |
| Resistance to attacks (20) | supporting | **primary** | **primary** (tool output, reviewer) | **primary** | **primary** | supporting | |
| Reproducibility and failure analysis (15) | every component: §9, §10, §14 | | | | | | |

## 4. Rules for every component report

1. **Every claim has evidence**: a file and line, a test ID, or a number from a results file. "The policy blocks unlimited approvals" needs the rule's location and the test that shows it.
2. **Numbers come from result files, never from memory.** Quote the file they come from. If you rerun, update the number and the file together.
3. **Failures appear next to successes.** A component with no reported failures will read as untested. Each failure uses the format in §7.
4. **Existing vs built is explicit.** Name every third-party component with its version or revision and licence, and keep it separate from what we wrote.
5. **Information and authority use the shared vocabulary** in §5, so the tables can be merged into `components.md` without rewording.
6. **Submission hygiene** (Submission §3 and §5):
   - never name our IIT; use the registered team code;
   - only test accounts and synthetic data. No real keys, seed phrases or personal data in any file, screenshot or log excerpt;
   - nothing from `core/.env` (API keys, HF token).
7. **Length:** a component report is up to about 4 pages. Its section in `components.md` is about 1 page. Put detail in the report and link to it.

## 5. Shared vocabulary for information and signing authority

These tables are filled per component (template §5 and §6) and merged into `components.md`.

### 5.1 Data classes

| Code | Data class | Examples |
|---|---|---|
| D1 | Secrets | private keys, seed phrases, keystore files, API keys, passwords |
| D2 | Personal data | names, emails, phone numbers, addresses, ID numbers |
| D3 | Wallet data | user address, balances, contacts' addresses, ENS names, transaction history |
| D4 | Request content | the user's prompt, attachments, conversation history |
| D5 | External content | web pages, documents, tool and API responses |
| D6 | Transaction data | calldata, recipient, value, approvals: what becomes public on chain |

### 5.2 Access levels for each data class

| Level | Meaning |
|---|---|
| `none` | never receives it |
| `masked` | receives it only with placeholders, such as `<PERSON_NAME_1>` |
| `raw-transient` | sees the raw value in memory, and does not store or log it |
| `raw-stored` | stores it; state where and how it is protected |
| `sends-out` | passes it to an external party; name the party and say why |

### 5.3 Signing authority levels

| Level | Meaning |
|---|---|
| A0 | No effect on actions: explains only |
| A1 | Reads chain or external state |
| A2 | Prepares a proposal (unsigned) |
| A3 | Checks or vetoes a proposal (policy, simulation, review) |
| A4 | Signs or executes **after explicit user approval** |
| A5 | Signs or executes **without per-action approval, within limits the user set and can revoke** (e.g. Autopay) |

Any component at A4 or A5 must say:
- whose key it is;
- where the key lives;
- what the user approved;
- how the signed payload is shown to match that approval;
- how the user revokes the authority.

### 5.4 External parties

Each component lists which of these it talks to, and what each one sees:
- LLM provider
- RPC node
- block explorer / ABI service
- web pages fetched by `extract`
- price / fiat APIs
- Hugging Face (model download only)
- any other

## 6. Per-component report

Use [component_template.md](component_template.md). Do not change the section numbers, because the assembly in §8 relies on them.

**Worked example (C2, input firewall).** Most of C2 already exists in `input_firewall/eval/result_final/`:

| Template section | Where it already is |
|---|---|
| §2 Existing components | README "Models compared" and "Decisions" (Horizon, BERT-small-PII, pinned revisions) |
| §4 Design decisions | README "Decisions" + `eval/RULES.md` (selection rules written before results) |
| §7 Threats handled | REPORT suites C, E1–E4, F |
| §9 Tests and results | `results_summary.json`, conformance suite (554 cases) |
| §10 Failures | README "Known limitations" + REPORT failure analysis |
| §11 Resources | latency and RAM rows |

C2's report mainly needs §5, §6 and §12 written in the shared vocabulary. The other components should reach the same evidence standard.

## 7. Failure entry format

This is used in template §10 and copied as-is into `docs/failure_analysis.md`.

```markdown
### <ID, e.g. C4-F2>: <one-line failure>
- **Reproduce:** command or test ID; expected vs observed
- **Frequency / impact:** n of N cases; which criterion it hurts; worst outcome
- **Root cause:** the technical reason (code location), not a restatement of the symptom
- **Fixes compared** (same conditions, same test set):

  | Option | What improves | What it costs (latency, false positives, UX, complexity) | What still fails |
  |---|---|---|---|
  | current | | | |
  | fix A | | | |
  | fix B | | | |

- **Decision:** adopted / not adopted, and why
- **Remaining weakness:** what an attacker or a user can still hit; which other component mitigates it
```

A failure with no fixes compared counts as "a list of limitations", which the PS says is not enough. If a fix was not tried, say why, and estimate its cost.

## 8. Assembling the final documents

1. **Component reports done.** Every section of the template is filled, and every evidence link resolves.
2. **`docs/components.md`.** Fill [components_skeleton.md](components_skeleton.md):
   - §2 merges every report's §2;
   - §3 merges every §3;
   - §4 merges the §5 and §6 tables into one matrix;
   - §5 takes each report's §1 + §4 (top 3 decisions) + §8, condensed to one page.
3. **`docs/failure_analysis.md`.** Concatenate every report's §10, ordered by criterion, then by severity. Add one cross-component section on attacks that pass one layer but are stopped by another (defence in depth).
4. **`docs/README.md`.** Merge §11 (resources) into one table, and §14 into one setup sequence.
5. **`tests/results.json`.** One entry per suite, with these fields: component, criterion, cases, pass, fail, results file, commit.
6. **Final check:**
   - [ ] the 5 test categories from Submission §2 each have at least one suite and a result;
   - [ ] every A4/A5 component answers the five questions in §5.3;
   - [ ] every external party in §5.4 is listed with what it sees and why;
   - [ ] public transaction data (D6) is explained for each task: what it reveals, and what we keep off chain;
   - [ ] there's no IIT name, no real secrets and no `.env` contents, across the repo;
   - [ ] all numbers trace back to one commit, or the commit is stated next to the number.
