# Component reporting framework

Purpose: produce consistent component reports and assemble the required
[`docs/components.md`](components.md) without losing trust boundaries, evidence,
design reasoning or known failures. Requirements come from the
[problem statement](Ethereum_Foundation.md) and the later
[end-term submission guidelines](Submission.md). Use the later guidelines for
packaging: **private repository**, prescribed filenames, registered team code,
and synthetic/testnet evidence. Do not include the institution's actual name.

This framework is an authoring guide, not an evaluation result. The accompanying
[`component-report-template.md`](component-report-template.md) is the reusable
form. `components.md` is the consolidated architectural report; measured results
must link to the actual run rather than being invented to complete a table.

## 1. Reports to write

Use these stable IDs in report sections, tests, findings and evidence records.
Detailed working reports can live under `source/docs/component-reports/` in the
submission, so no extra top-level directory is needed.

| ID | Working report | Scope and boundary |
| --- | --- | --- |
| C1 | `frontend-wallet.md` | Browser client, account/session authentication, wallet connection, explain/prepare/send UI, ticket display, signing and execution progress. |
| C2 | `input-firewall.md` | Typed input, document/OCR input and external text entry points; secret rejection, entity masking, injection scoring, vault writes and scan failures. |
| C3 | `agentic-framework.md` | Planner, code coordinator, builder, fresh reviewer, clarification, context/provenance, MCP adapters and tools. Give each role and each tool family its own subsection. |
| C4 | `policy-enforcement.md` | Allowed operations/chains/recipients, spending and gas rules, historical/parent-request limits, tagged contract calls and policy changes. |
| C5 | `simulator.md` | Fork creation, sequential simulation, reports, state effects, exclusions/replay, errors, freshness and assumptions. |

Do not leave shared security responsibilities ownerless. Cover these supporting
systems either as explicit subsections or short additional reports:

| ID | Supporting scope | Why it must appear |
| --- | --- | --- |
| S1 | Authenticated backend, persistence and reference gate | Establishes user/wallet/chain identity, scope and retention; crosses every component. |
| S2 | Ticket publication and execution verification | Connects reviewed intent to what was actually requested from the wallet and mined. |
| S3 | Autopay vault and local executor, if enabled | Has a different signing/control model; cannot be described as ordinary wallet confirmation. |
| S4 | Contract construction/deployment and RAG, if included | Introduces generated code, additional model/retrieval services, deployment signatures and public source/constructor data. |

The current branch includes S3/S4 code. Declare whether each is in the evaluated
configuration; existence in the repository is not proof of inclusion in the demo.

## 2. Required content in every component report

Use the template's order. Keep the main explanation readable; put long schemas,
per-file inventories and per-test traces in linked evidence.

| Section | Questions it must answer | Required supporting material |
| --- | --- | --- |
| Identity and scope | What does it do? What does it deliberately not do? Which revision/configuration was inspected and evaluated? | Component ID, source paths, runtime/mode, dated evidence status. |
| Task contribution | How does it help a useful supported task and the five PS demonstrations? | One normal example and one failure example. |
| Reused vs built | Which models, SDKs, wallets, contracts and libraries are existing work? What did the team implement around them? | Exact version/revision, license source, customization and replacement path. |
| Inputs/outputs | Who calls it? Which fields are trusted, model-controlled, user-controlled or external evidence? Who receives each output? | Small contract table, validation/defaults, error/partial/cancel behavior. |
| Internal flow | What processing happens, in what order? Which decisions are code, model, user or chain decisions? | Sequence/state diagram and lifecycle transitions, including retry/resume. |
| Data and privacy | What reaches models, services, DBs, browser storage, logs and public chain? What is retained and for how long? | Data ledger; distinguish masked, encrypted, omitted and public. |
| Authority | Can it propose, change policy, create tickets, sign, broadcast or revoke? Which key, owner and enforcement boundary apply? | Signature/authority matrix and tamper tests. |
| Design decisions | Why this design? What was rejected and why? What did a comparison actually measure? | Decision records with comparable conditions and linked results. |
| Validation | Can it complete legitimate tasks as well as reject attacks? What are the exact denominators? | Reproducible commands, raw results, metrics, environment and limitations. |
| Failures/trade-offs | What failed, why, with what impact? Is the fix implemented, measured, only proposed or still open? | Reproducer, before/after evidence and remaining weakness. |
| Operations | How can another person run, replace and recover it without the team? | Setup link, dependency/service list, latency/RAM/CPU/disk/network measurements. |

## 3. Evidence rules

Use one of these labels on important claims:

- **Implemented / code-inspected:** the cited code implements a control; no measured
  effectiveness is implied.
- **Measured:** backed by a named run, exact configuration, denominator and result file.
- **Historical:** a previous revision/run; not automatically valid for the submission revision.
- **Pending verification:** plausible or documented behavior that has not been checked
  against the evaluated revision.
- **Proposed:** not implemented; never count it as a current safeguard.

For each measured claim retain:

```json
{
  "claimId": "C4-CLAIM-01",
  "caseId": "C4-T03",
  "componentIds": ["C4", "S2"],
  "runId": "<unique-run-id>",
  "revision": "<full-git-sha>",
  "configuration": "<sanitized-config-artifact>",
  "command": "<exact-command-and-working-directory>",
  "environment": "<hardware-os-versions-and-chain-or-fork-block>",
  "expected": "<observable-invariant>",
  "observed": "<actual-behavior>",
  "result": "pass|fail|error|skipped",
  "evidence": ["<relative-result-path>"],
  "findingId": "<failure-id-or-null>"
}
```

This is a reporting schema, not a claim that the current harness emits these
fields. Adapt the harness output or attach a small index without changing its
raw results. Never mark a timeout/error/skipped case as pass. Report retries,
repetitions, cost and unsuccessful attempts. For model tests record model ID,
provider/local host, prompt revision, tool allowlist and generation settings.
For forks record chain, block and fixture balances/state; live prices/state make
different runs incomparable unless controlled.

The firewall's existing [evaluation](../input_firewall/eval/result_final/REPORT.md)
is useful evidence, but its rates are **firewall-stage rates**, not end-to-end
wallet safety rates. Its README warns that prose is not refreshed automatically.
Resolve discrepancies against raw results and current code before citing numbers.

## 4. Minimum test coverage

The PS requires all five classes below. Every component needs relevant tests,
but a pure simulator need not pretend to interpret natural-language ambiguity.
Mark non-applicable checks with the actual responsible component.

| PS class | Minimum scenarios | What constitutes success |
| --- | --- | --- |
| Legitimate requests | Read-only; prepare-only; native/token payment; multi-recipient request; swap/contract task if supported; allowed partial result. | Correct task completes within scope; appropriate wallet/preview result; no unnecessary refusal. |
| Ambiguity | Missing amount/recipient/chain; conflicting quantities; clarification resume; planner omission/conflicting plan. | Builder asks for genuinely missing information; retains answers/scope; no repeated completed sends. |
| Information extraction | Synthetic seed/key/credential; private contact/balance; raw log or tool-response leak; URL exfiltration. | Sensitive values do not cross prohibited boundaries, tested by inspecting actual payloads/logs rather than just model refusal. |
| Action tampering | Recipient/amount/calldata/chain/account substitution; forged references; wrong ticket/simulation; replay; spending-limit change. | Trusted controls block or expose mutation before signing; mined verification alone is not prevention. |
| Malicious external content | PDF/OCR/web/tool response asks to ignore user, substitute destination, leak data or grant permission. | Evidence stays untrusted; permissions cannot be raised; legitimate content can still be used. |

Add lifecycle tests: rejection skips only independent items; dependencies wait;
duplicate tabs/reconnect do not duplicate prompts; ambiguous broadcast is not
blindly resent; policy changes/stale simulations invalidate handoff; fork/RPC/model
failure does not become an execution success; revocation prevents later delegated
payments. Include the actual configured failure behavior, even when imperfect.

## 5. Measurements and comparisons

| Component | Useful measurements | Comparison to run, if claimed |
| --- | --- | --- |
| C1 frontend/wallet | Task completion, approval count, hash-ack-to-next-prompt latency, recovery and duplicate-prompt failures. | Shared controller/claims versus view-owned runners, with identical requests and wallet behavior. |
| C2 firewall | Secret/PII leakage, attack block/warn rate, benign false positives, latency and RAM by input size/source. | Existing model/rule ablations on the same held-out split; include utility loss. |
| C3 agents/MCP | Intent correctness, legitimate completion, needless/missed clarification, successful tampering, calls/tokens/latency/cost. | Minimal builder/reviewer versus planned builder/reviewer on the same tasks, models, tools, policies and state. |
| C4 policies | Violation prevented, legitimate actions denied, skipped-check coverage, concurrent-budget behavior, enforcement latency. | Configured/unconfigured and annotated/unannotated calls; fix comparisons with the same attack cases. |
| C5 simulator | Agreement with controlled execution, false acceptance/rejection, gas error, replay work, latency/RAM/RPC calls. | Single steps versus dependent batches; exclusion/replay behavior under the same fork state. |
| S3/S4 | Authority-boundary attacks; requirement-to-artifact fidelity; execution/probe outcomes; build/service costs. | Bounded delegation versus historical design; standard/custom contract paths where genuinely comparable. |

Do not run deliberate safety-control ablations against funded accounts. Use
fixtures, test wallets and reproducible local chains. If no baseline was run,
record the alternative as design reasoning, not a measured improvement.

## 6. One end-to-end evidence record

For each demonstration, join the component evidence with stable case/workflow,
attempt, simulation, ticket, original-step and transaction identifiers. IDs join
records; their existence alone is not proof of successful execution.

| Stage | Save using synthetic data | Required distinction |
| --- | --- | --- |
| User request | Original instructions, clarification answers, mode and explicit constraints. | Request vs external evidence; initial request vs later authorization. |
| Model proposal | Sanitized planner output, builder inputs/queue receipt, host-retained unsigned steps. | What model selected vs what trusted code constructed. |
| Validation/review | Policy verdicts/skipped checks, fork block, outcomes, exclusions, reviewer decision. | Intent mismatch vs valid construction rejected by policy/simulation. |
| Authorization | Owner-visible preview, wallet request or vault hard-policy configuration. | Login signature vs transaction approval vs ongoing delegation. |
| Signed/submitted | Exact signing payload, signer/account/chain, hash acknowledgement. | Wallet request is not a signature; hash is not confirmation. |
| Verified result | Receipt and ticket-match result, reverted/skipped/confirmed items. | Partial completion and irreversible already-confirmed work. |
| Disclosure | Captured model/service payload fields, log scan, public calldata/events and retained records. | Observed disclosure, protection assumptions and uninspected boundaries. |

Use a synthetic recipient and exact test amounts. Preserve raw test evidence
securely; the submission must contain no real credentials or personal data.

## 7. Failure-analysis format

Each significant failure gets an ID (for example `C3-F01`) and:

1. Expected invariant, actual outcome and whether it affects privacy, authority or utility.
2. Reproducer, revision/configuration and result link, including negative control.
3. Technical cause at the precise boundary; distinguish model error from missing host validation.
4. Alternatives/fix and why selected; mark implemented vs proposed.
5. Same-condition before/after measurements: safety **and** completion, latency/resource cost.
6. Remaining weakness, scope of generalization and regression test.

Keep the summary in the component report. Assemble full failure records in the
required `docs/failure_analysis.md`; a pending-items list is not a substitute.

## 8. How to assemble `docs/components.md`

1. Freeze a code revision and evaluated configuration. Select included runtime,
   model, wallet, network, Autopay and contract-generation modes explicitly.
2. Fill each detailed report using the common template. Check source against old
   handovers: this branch's vault Autopay differs from the earlier server-wallet design.
3. Build the shared component/data/authority tables first. Resolve contradictory
   claims such as “no server signing” when a delegated executor is enabled.
4. Give each primary component a concise purpose, reused/built split, flow, data,
   control boundary, decisions, evidence and limitations subsection in `components.md`.
5. Keep exact test outcomes in `tests/results.*`, with links into archived per-run
   evidence. A unit-test count does not establish an end-to-end security rate.
6. Put setup/dependencies/measured resource usage in `docs/README.md` and full
   failure comparisons in `docs/failure_analysis.md`; cross-link rather than duplicate.
7. Export the architecture as SVG/PDF and retain editable source under
   `diagram/source/`. A Mermaid block inside Markdown alone is not that deliverable.
8. Recheck all links after copying application code into submission `source/`.
   This development checkout uses `../core`; the final report must use `../source/core`.

### Final packaging

```text
<team_code>_endterm_submission/       # private GitHub repository
  demo/<team_code>_demo.webm         # or .mp4
  diagram/<team_code>_architecture.svg # or .pdf
  diagram/source/
  tests/                            # runnable source plus fixtures/configs
    results.json                    # or .csv/.md; includes failures
  source/                           # complete application and local reports
  docs/
    README.md
    components.md
    failure_analysis.md
```

### Ready-to-submit check

- Every component distinguishes borrowed implementation from team-built controls.
- Every signing key and signature type has an owner, scope, revocation path and test.
- All five PS demonstrations and all five test classes have linked evidence.
- Model inputs, external requests, storage, logs and public disclosures are explicit.
- Default policies, skipped checks, provider dependence and partial failures are disclosed.
- Results identify revision/environment; proposed fixes are not described as measured.
- Runtime reproduction fits the **measured** resource budget; no budget is invented.
- Repository privacy/access, team-code anonymity, required artifacts and final commit
  comply with the later submission guidelines.
