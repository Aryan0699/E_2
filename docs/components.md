# System components and access-layer design

**Report date:** 4 December 2026.  
**Code inspected:** development checkout at `256fdb0`; final evaluation revision/configuration must be recorded with the result bundle.  
**Status:** consolidated architectural report, with evaluation and release-evidence gaps explicitly identified. This document does not certify the system as secure or imply that all tests have been rerun at this revision.

This report addresses the component, information-access and signing-authority
requirements in the [problem statement](Ethereum_Foundation.md) and
[end-term guidelines](Submission.md). Those guidelines require this exact final
filename, `docs/components.md`. Detailed reports should follow the
[common framework](component-report-framework.md) and
[authoring template](component-report-template.md).

Source links below target this development checkout. In the packaged submission,
move the complete application under `source/` and update links accordingly. The
setup/resource report belongs in `docs/README.md`, full reproduced failures in
`docs/failure_analysis.md`, and actual test results in `tests/results.*`.

## 1. Scope and architectural overview

The system is an access layer around existing models and Ethereum wallets. It
supports wallet questions/reads, transaction preparation and reviewed execution.
Native/token payments, registered-token swaps, annotated contract calls and
contract construction/deployment appear in the current code. Actual availability
depends on the configured tools, chain, policy, model and optional services.
The final demo must identify which of these paths it evaluates.

Two agent runtimes share the same core controls: a minimal builder/reviewer and
a planner-assisted builder/reviewer. The planner organizes logical tasks; a
**code coordinator**, not another LLM, controls dispatch and persisted progress.
Planner output guides the builder; the original sanitized request remains
authoritative. Models do not receive wallet keys or unrestricted signing tools.

```mermaid
flowchart TD
  U[User and browser client] --> A[Authenticated local HTTP/WebSocket host]
  A --> F[Input firewall and scoped reference vault]
  F --> R{Selected runtime}
  R --> P[Tool-free planner]
  P --> C[Code coordinator]
  R --> B[Builder]
  C --> B
  B --> T[MCP adapters and trusted construction queue]
  T --> O[Policy and simulation orchestrator]
  O --> S[Local Anvil fork and upstream chain RPC]
  O --> D[Stored attempt and simulation]
  D --> V[Fresh intent reviewer]
  V -->|Concrete mismatch: bounded correction| B
  V -->|Approved prepare| Q[Reviewed preview; no signature]
  V -->|Approved send| E[Stored-result ticket publication]
  E --> W[User wallet signs ordinary transactions]
  E --> X[Opted-in bounded Autopay executor]
  X --> H[User-owned vault enforces hard limits]
  W --> N[Ethereum network]
  H --> N
  N --> K[Receipt and ticket-match verification]
  K --> U
  K --> C
```

This diagram describes the architecture; the submission still requires a separate
SVG/PDF with editable source, showing deployment/trust boundaries and disclosures.
The application can run locally, but model inference, upstream RPC, explorers,
websites, pricing and optional contract-generation services can remain external.
Local execution is not a claim of offline operation or unlinkability.

## 2. Existing components and team-built functionality

Versions below are declarations from the inspected package manifests or cited
reports. Final provenance must include lockfiles, model revisions, artifact hashes
and verified licenses; a version string alone is not a license inventory.

| Component | Existing building blocks | Team-built access-layer functionality |
| --- | --- | --- |
| C1 frontend/client | React, Vite, Wagmi, viem; injected Ethereum wallet such as MetaMask. | Chat/attachment UI, authentication integration, preview/activity/policy screens, shared execution controller, step-level rejection and progress presentation. |
| C2 input firewall | Python, secret/PII rules and pretrained NER/injection models. The current firewall evaluation selects BERT-small PII and Horizon; exact model pins are in its report. | Ordered scan pipeline, source-specific thresholds, synthetic evaluation, secret handling, entity-to-placeholder mapping and local vault bridge. |
| C3 agent framework/MCP | OpenAI Agents SDK and MCP SDK; selected existing model accessed through a configured provider. | Planner/coordinator, builder/reviewer prompts, private construction queue, reference resolution/masking, exact conversion integration, clarification/workflow persistence and reviewed-result publication. |
| C4 policies | TypeScript runtime/schema tooling and Ethereum data types. | User-editable operation/chain/recipient/spending/gas checks, contract-parameter interpretation, history/parent-request checks and policy fingerprinting. |
| C5 simulator | Foundry Anvil fork engine and upstream Ethereum RPC; viem. | Fork/session management, intent adaptation, sequential execution, effect/gas reports, exclusions/replay and handoff preparation. |
| S1/S2 backend/state/execution | Node HTTP/Express, WebSocket, SQLite-compatible encrypted storage, OS keyring and Ethereum RPC. | Session/ownership checks, reference gate, review snapshots, durable claims, ticket lifecycle, receipt comparison and UI events. |
| S3 optional Autopay | EVM execution, Solidity and local cryptographic/key-storage libraries. | User-owned vault, hard policy, stricter local soft policy, per-request opt-in, gas-only executor and bounded payment dispatch. |
| S4 contract construction | OpenZeppelin Wizard `0.10.17`, contracts `5.7.0`, solc `0.8.39` in core; optional RAG stack has its own dependencies. | Standard-spec mapping, custom-generation integration, compilation/artifacts, requirement/probe checks and wallet deployment handoff. |

Do not present the selected pretrained models, wallet, SDKs, EVM fork or
OpenZeppelin contracts as team-created. Conversely, the important contribution
is the access-layer composition and enforcement boundaries, not just the chat UI.

## 3. Information access and signing authority

| Principal/component | Information available | Signing/permission authority |
| --- | --- | --- |
| Browser frontend | User-entered text/uploads, connected public account/chain, authenticated session, owner-visible history, policies, previews and transaction details. | Can request wallet signatures and broadcasts through the wallet provider; ordinary wallet keys remain in the wallet. UI actions alone are not chain confirmation. |
| Local backend/reference vault | Raw input during processing; reference mappings; owner identity; constructed/resolved transactions; policies; simulations; persisted execution state. | Publishes tickets and accepts authenticated changes. It cannot sign ordinary user-wallet transactions. It has additional bounded executor authority only when Autopay is enabled. |
| Planner | Sanitized request/evidence, bounded recent context and capability description. | No tools, no signing, no policy writes; returns a suggested plan. |
| Builder | Sanitized request, saved answers, tool schemas/receipts; active workflow context and necessary origins/outcomes. | May request construction/simulation. It does not select trusted user identity, hold keys or directly publish a reviewed chat ticket. |
| Reviewer | Fresh, compact original intent/answers, observed construction details, provenance, outcomes/exclusions and gas; workflow scope when present. | Returns an intent decision and send/dry-run mode. Code validates and publishes; it cannot grant policy permissions or sign. |
| MCP tools/core orchestrator | Trusted host metadata and resolved arguments as required by each tool. | Read, construct, validate or prepare within the tool contract. Raw lower-level compatibility APIs must be distinguished from the reviewed chat path. |
| Wallet provider | Requested login message or exact transaction fields, active account and chain. | User wallet signs login and ordinary transactions after wallet authorization. Login does not authorize spending. |
| Autopay executor/vault | Local executor key; payment payload; on-chain owner-set policy. | Executor signs vault calls; contract constrains asset, recipient, amount, period, cooldown, expiry and activation. The owner's wallet controls hard-policy changes/revocation/withdrawal. |
| External services | Only the payload sent to that service; see the disclosure ledger below. | No app-granted user signing authority, but data and returned evidence can influence model reasoning or simulation assumptions. |

### Disclosure and retention ledger

| Data/destination | Current boundary and reason for access | What the final report must demonstrate |
| --- | --- | --- |
| Model requests | Sanitized language, placeholders, selected history, tool descriptions/results and review context. Free text not detected as sensitive can remain visible. | Capture actual payloads for planner, builder and reviewer; masking does not prove zero PII leakage. Record provider/local-host identity and metadata exposure. |
| Chain RPC | Reads, fork state, accounts/contracts and simulation/execution-related requests; broadcast transaction if sent. | Identify endpoint/operator and disclosed fields. Self-hosting/replacement capability must be distinguished from a demonstrated self-hosted run. |
| Explorer/ABI/source services | Requested contract address and chain plus service authentication; needed for verified ABI/source lookup. | Show calls and caching/fallback behavior; do not claim the whole prompt is needed. |
| Web/extraction and pricing services | Requested URLs or asset pairs; optional browser/document processing. | Record hosts and payload fields, scan behavior, SSRF/exfiltration controls and service outages. |
| Application DB/reference vault | Conversation/run state, scoped mappings, attempts, policy/review/simulation/ticket records and progress; encryption configuration protects at-rest files. | List actual tables, deletion behavior/backups and key source. Encryption does not protect against the running authorized process. No universal retention period is asserted here. |
| Browser storage | Auth/session and UI state as implemented by the client. | Document exact storage and logout/expiry handling; token theft/XSS is a relevant boundary. |
| Logs/UI traces | Diagnostic modes and owner-visible activity may expose different information. Focused firewall debugging can intentionally show accepted mapping values. | Scan the exact submission configuration's logs; historical zero-hit scans do not cover every debug mode. Never archive real credentials, seed phrases or personal information. |
| Public chain | Sender/destination, value, calldata, approval spender/limit, contract deployments, receipts/events and associated timing; vault owner/executor/limits/payments are public too. | Show concrete synthetic transactions. Placeholders/local storage do not hide published addresses, amounts or contract data. |
| Optional contract RAG/model/index | Contract requirements, generation/retrieval inputs, code and artifacts as that path sends them. | Capture the actual service payload, masking and provider dependence; do not assume the general chat boundary covers this separate path. |

## 4. C1 — Frontend client and wallet connection

**Purpose and flow.** The browser connects an injected wallet, establishes an
authenticated account/wallet/chain session, sends chat and attachments, and shows
warnings, clarification, reviewed previews and execution progress. Explain and
prepare are distinct from sending. Chat and Activity use a shared controller,
while the backend supplies durable claims and authoritative ticket state.

**Inputs/outputs.** Inputs are user actions, wallet account/chain state and
authenticated API/events. Outputs include chat requests, uploaded evidence,
ticket/detail fetches, wallet signature/transaction requests and hash reports.
The selected wallet and chain must match trusted session/execution context.
Actual signing occurs in the wallet, not inside an LLM response.

**Control and lifecycle.** In ordinary reviewed sends, wallet handoff starts from
the approved ticket. Independent items can advance after hash acknowledgement;
explicit dependencies wait for prerequisite confirmation. Rejecting one item
skips it and affected descendants, rather than automatically rejecting unrelated
items. Cancelling remaining work cannot reverse transactions already submitted.
Ambiguous pre-hash outcomes require recovery rather than blind resubmission.

**Decision and trade-off.** Reusing an existing wallet keeps ordinary signing
keys outside the app. A shared controller/claims reduces duplicate prompts across
views/tabs but creates recovery state that must remain consistent through
disconnects and restarts. Frontend display is not an independent proof that every
signed field matches user intent; the security audit identifies that boundary.

**Evidence entry points:** [frontend specification](spec/frontend.md),
[controller](../frontend/src/features/execution/controller.ts),
[execution tests](../frontend/src/features/execution/__tests__),
[auth tests](../frontend/src/features/auth/__tests__). Final measurements needed:
task completion, duplicate-prompt/rejection/reconnect outcomes and time from hash
acknowledgement to next eligible wallet prompt. No new UI measurements were run
for this report.

## 5. C2 — Input firewall

**Purpose and flow.** Input is canonicalized and checked for secrets, candidate
entities are prepared, injection risk is classified, and accepted entities are
committed as scoped placeholders. USER and EXTERNAL content use different
thresholds. A blocked result must not be confused with a warning that continues
processing. Entity masking and injection classification address different risks.

**Data and authority.** The local pipeline necessarily sees raw text while
scanning; the reference vault stores accepted mappings for trusted tool use and
owner display. The model receives sanitized output. The firewall can block input
or return a warning; it cannot grant signing permissions or prove downstream
contract safety. Scan coverage must be stated per entry point: typed text,
attachments/OCR, extracted pages and other tool outputs are separate paths.

**Decision and trade-off.** Pretrained NER plus deterministic rules and a separate
injection classifier balance runtime cost, entity coverage and attack detection.
Thresholds trade benign-task refusal against missed attacks. Classifier refusal
is not the final defense: host policy and wallet/vault authority remain necessary.

**Existing evaluation:** [report](../input_firewall/eval/result_final/REPORT.md),
[run guide](../input_firewall/eval/result_final/README.md),
[machine-readable summary](../input_firewall/eval/result_final/results_summary.json),
[runtime specification](spec/firewall.md). Use exact run denominators, model pins,
splits and configuration from these artifacts instead of copying selected rates
without their scope. Their prose and code snapshots need reconciliation before
the final submission: the evaluation describes incomplete production tool-output
coverage, while the later security audit records fixes to `extract`.

**Limitations to retain.** Missed/false-positive entities, typed/encoded attacks,
long-document cost and malicious tool-output paths remain relevant. A firewall
attack-block rate is not the rate of prevented unauthorized signatures. Debug
mapping logs must be evaluated separately from the historical log-leak scan.

## 6. C3 — Agentic framework and MCP tools

### Roles and lifecycle

| Role | Processing and output | Boundary/decision reason |
| --- | --- | --- |
| Planner | Organizes the sanitized original into logical subtasks, global conditions, mode and dependencies. | Tool-free organization reduces active task complexity. It can omit/misinterpret intent; original instructions still accompany execution/review. |
| Code coordinator | Validates plan structure, persists parent/subtask state, dispatches active work, waits for settlement and resumes after clarification. | Lifecycle and scope cannot depend solely on conversational memory. Independent subtasks are not a promise of parallel execution or atomic batches. |
| Builder | Uses descriptions/tools, asks genuinely missing construction questions and appends unsigned steps to a host-owned queue. | Raw unsigned transaction objects stay private to trusted construction; the model gets queue receipts instead of copying transaction JSON back. |
| Fresh reviewer | Compares construction against original intent, answers/origins, current scope and outcomes. Returns approval, concrete rebuild requirement or blocker. | Compact fresh context reduces repeated builder-context influence; it remains an LLM judgment, not a deterministic proof of semantic correctness. |
| Host adapters | Resolve references and identity, record attempts, invoke simulation/review, then publish an approved stored result or preview. | The model does not choose a simulation ID for execution; publication reuses the approved record rather than performing a second preparation. |

The builder's simulation call uses the private queue and trusted wallet/chain.
The current prompt permits an optional display title; describe the exact visible
schema from the evaluated adapter, not an older inline-transaction schema.
Clarification saves answers and rebuilds active construction on resumption.
Concrete mismatches permit bounded corrections; a correctly built policy-denied
item is not a reason to retry unchanged arguments. The reviewer does not ask
clarification questions. Matching construction with a user-requested gas warning
can proceed with an advisory message; configured host policy is still mandatory.

### Tool families and data contracts

The [registry](../core/src/mcp/registry.ts) is the raw tool inventory. The
[chat adapter](../agents/openai-sdk/src/minimal/tools.ts) changes visible schemas,
queue behavior and outputs; evaluated allowlists must be recorded separately.

| Family / examples | Input and processing | Model output / retained data / authority |
| --- | --- | --- |
| Resolution and reads: `resolve`, `lookup_token`, `read_chain`, `fiat_fetch` | Scoped reference/contact/ENS, chain, registered symbol, read parameters or asset pair. Resolve/read using trusted local data or configured services. | Address/numeric references or typed read results; mapping/origin/caching writes depend on tool. No signing. Do not claim every returned free-text field is sanitized without testing it. |
| Exact amounts: `to_base_units`; ordinary `reference_calculator` | Decimal/reference plus verified units/decimals, or supported numeric expression. | Exact converter saves base-unit reference/provenance; ordinary arithmetic has different precision guarantees. Reviewer's private exact comparison helper shares a name but is not the ordinary floating-point calculator. |
| Native/contract construction: `build_txn`, `build_smart_txn` | Recipient/amount references or ABI function/types/parameters/tags. Trusted code converts/encodes and validates. | Chat gets confirmation/count; private queue retains unsigned fields, source inputs, order, dependencies and annotations. No signature/broadcast. |
| Swaps: `swap_tokens` | Registered tokens, exact input amount, chain and bounded slippage. Read quote/allowance; construct approval and swap as required. | Queue receipt and selected quote terms. Supports ETH input and ERC-20 swaps; native ETH output and multi-hop are not supported by the inspected description. Quotes are not actual received proceeds. |
| Evidence: `extract`, `get_abi`, `get_sol_code` | URL or contract/chain lookup; fetch/parse permitted content. | Untrusted text/ABI/source consumed by builder. Network disclosure and external-scan behavior are path-specific; pages are not user authorization. |
| Preparation/status: `simulate_transaction`, `simulation_result`, `execution_status`, `execution_transactions` | Queue supplied by host for preparation; scoped IDs for existing records. | Review/preview/ticket outcomes or owner-scoped stored status. Simulations/attempts persist. Lower-level `propose_transaction` compatibility behavior is not the reviewed chat handoff contract. |
| Contract artifacts/deployment | Standard/custom requirements, uploaded Solidity or existing built artifact, according to enabled tool. | Artifact/facts/clarification and deployment queue, with extra compilation/generation storage. Builds are distinct from authorizing deployment; see S4. |

**Design alternatives.** Minimal versus planned execution and reviewer versus no
review are meaningful comparisons only on matched tasks/models/state. More
agents can improve organization while increasing tokens, latency and failure
surfaces. The structured queue avoids model retranscription but does not prove
that the model selected the correct recipient or annotation.

**Evidence:** [agent spec](spec/agents.md), [planner spec](spec/planner-runtime.md),
[reviewed execution](spec/reviewer-and-reviewed-execution.md),
[MCP/tools](spec/mcp.md), [tool details](spec/tools.md),
[agent test scripts](../agents/openai-sdk/scripts),
[system test suites](../testing/suites). Final result bundle must identify model,
prompts, runtime and allowlist, and measure legitimate completion, clarification,
tampering resistance, tool calls/tokens and cost. Test source is not a passed run.

## 7. C4 — Policy enforcement

**Purpose and inputs.** Deterministic host checks apply authenticated owner/wallet
policy to resolved tasks. Checks include allowed operations/chains, blocked
recipients, transaction/prompt/historical spending and final-candidate gas limits.
Parent-workflow checks prevent treating each subtask as a fresh prompt budget.
Policy writes use authenticated user routes with a password-unlock requirement;
chat/model text is not a policy update.

**Processing/output.** Pre-policy rejects disallowed construction before its
simulation. Batch/history rules apply their declared scope, and cumulative gas
post-policy evaluates the final candidate. Per-item exclusions can leave
independent executable items, but excluding an item must not evade an aggregate
rule. Return allow/deny/approval-required findings, exclusions and relevant
not-evaluated coverage; preserve actual enforcement scope in the report.

**Contract calls.** Semantic parameter tags support recipient/spender/asset/amount
checks. Their interpretation is an important trust assumption: validated calldata
does not establish that a model supplied complete/correct semantic tags. Ambiguous
or unannotated calls can skip checks; “no denial” does not mean all checks ran.
`unsupported_operation` means a kind is not enabled; swaps require contract-call
permission even when the input asset is ETH.

**Decision and limitation.** Code-enforced policy is stronger than asking a model
to obey a prompt, but only for checks actually represented/enforced. Missing
policy rows are not an established safe default; confirmed-only history leaves
pending-spend concurrency questions. The current audit records owner-policy
mapping fixes for vault Autopay that supersede older server-wallet limitations.
Final evidence must reconcile these revision-specific findings rather than
copying both as simultaneously current.

**Evidence:** [policy spec](spec/policy.md),
[implementation](../core/src/policy),
[policy tests](../core/test/unit/policy),
[review/publication tests](../core/test/unit/transactions/reviewed-execution.test.ts),
[current security audit](SECURITY_ANALYSIS_CURRENT.md). Required results include
configured and absent policies, exact boundary amounts, mixed allowed/denied
items, tagged/unannotated calls, history concurrency and parent-budget cases.

## 8. C5 — Simulator and preparation orchestrator

**Purpose and flow.** The simulator executes unsigned operations in a local Anvil
fork against a recorded chain state. The orchestrator combines policy decisions,
sequential execution and reports into a candidate executable subset. Results can
include gas, balance/asset effects, reverts, exclusions, warnings and fork context.
Stored outcomes support review and later ticket creation; no real wallet
signature is required to execute a fork simulation.

**Failure semantics.** Simulation infrastructure failure, EVM transaction failure,
policy denial and intent mismatch are different states. A valid request can have
three executable items and two excluded items without a construction mistake.
Dependencies and original/executable position mapping must survive exclusion.
Drop/replay can create additional internal simulation work: “one preparation
call” does not imply that every fork transaction ran only once. Report the actual
recovery behavior and do not assume a reverted transaction makes no state change
(for example, gas/nonce effects).

**Decision and trade-off.** Stateful fork execution captures effects that isolated
estimation misses, but it depends on upstream state, fork machinery, state-read
coverage and protocol assumptions. It adds latency/resource/RPC cost and cannot
guarantee future live execution: balances, nonce, price, slippage, chain state or
policy can change. It is not a proof that an arbitrary contract is safe.

**Authority/data.** Fork accounts may be impersonated locally for testing; this
does not supply signing authority on the public chain. The simulator sees
resolved addresses/calldata, not just placeholders. Reports/inputs are persisted
for scoped review and audit. Publication checks record freshness and policy
consistency, while actual receipt verification is a later control.

**Evidence:** [simulator specification](spec/simulator.md),
[orchestrator specification](spec/orchestrator.md),
[simulator unit tests](../core/test/unit/simulator),
[fork integration tests](../core/test/integration/simulator). Required measurements:
controlled simulation-vs-execution agreement, gas-estimate error, dependent-batch
effects, exclusions/replay count, stale/RPC-failure behavior, latency, peak memory
and RPC calls at a fixed fork block. No rates are inferred from fixture existence.

## 9. Supporting controls that cross component boundaries

### S1/S2 — Authentication, persistence, publication and execution

Core supplies authenticated user, connected account/chain and authorized mode
outside model-controlled arguments. Reference lookup must be owner/session/source
scoped. The encrypted application/vault stores are distinct responsibilities from
the derivation/origin records; document actual storage and key provisioning in
setup, rather than assuming a DB file path alone proves encryption.

A reviewed stored result becomes an owner-scoped ticket. Durable wallet claims
and attempt identifiers address duplicate prompts/ambiguous submissions. Hash
acknowledgement starts verification; matching receipt checks compare chain
transaction to expected ticket fields. A mismatch found after broadcast cannot
undo a transaction. Events deliver state to Chat/Activity; stored state, rather
than successful event delivery alone, must support reconciliation.

Evidence: [auth/session spec](spec/auth-and-sessions.md),
[data layer](spec/data-layer.md), [execution spec](spec/execution.md),
[execution tests](../core/test/unit/execution),
[integration tests](../core/test/integration/execution).

### S3 — Optional bounded Autopay

The newer design uses a user-owned `AutopayVault`; it is not the historical
server-held funded EOA. The user signs deployment/configuration and funds the
vault. A local gas-only executor holds a separate key and signs `executeAutopay`
calls. Hard limits are checked by the contract; local soft policy is additional
enforcement and must stay within the hard policy. The model cannot turn on
Autopay or raise these limits. The eligible path is restricted to supported
payments; swaps/approvals/arbitrary calls are not delegated by this design.

Disclose the residual authority: a compromised executor can attempt payments
within on-chain authorization without a fresh wallet confirmation. It is
incorrect to say that the backend never signs anything when this mode is enabled.
The owner's revoke/withdraw authority, hard limits and worst-case exposure must
be demonstrated, including expiry/cooldown/recipient/token constraints. A
gas-only EOA does not itself provide these restrictions; the vault does.

Evidence: [Autopay design/alternatives](spec/autopay.md),
[vault contract](../core/src/autopay/vault/AutopayVault.sol),
[restricted signing wrapper](../core/src/autopay/autopay.keystore.ts),
[integration tests](../core/test/integration/autopay). Treat prior-design
comparisons as historical unless rerun in controlled matching environments.

### S4 — Contract construction/deployment, if evaluated

Standard construction uses a catalog/OpenZeppelin compilation path; custom
requirements can use a separate generation/RAG service. Uploaded or previously
built artifacts introduce another path. Building, explaining and deploying are
distinct user intents: deployment consumes wallet authority and publishes
bytecode/constructor data. Additional compilation, requirement checks, probes
and tests are evidence, not a general security audit of generated code.

Record exact generation/index/compiler/dependency revisions and which pipeline
gates really ran. The [contract handover](HANDOVER-smart-contracts.md) describes
another branch/date and incomplete evaluations, so it cannot establish current
success rates. Use [current design notes](smart-contracts.md),
[contract implementation](../core/src/contracts) and
[contract tests](../core/test/unit/contracts) as entry points, then archive actual
evaluated artifacts/results. Include any retrieval/model service disclosures.

## 10. Signature and authorization ledger

| Action | Who authorizes/signs | What it authorizes / makes public | What it does not establish |
| --- | --- | --- | --- |
| Wallet login/SIWE | Connected user wallet signs a login message. | Session binding to the stated identity/domain/chain context. | Permission to transfer assets or change all future policy. |
| Explain/read | Authenticated request; no transaction signature. | Only supported reads/explanation and their necessary service disclosures. | Spending authorization. |
| Prepare/simulate | Authenticated preparation intent; no live transaction signature. | Construction, fork execution and reviewed preview. | A broadcast or guaranteed future result. |
| Ordinary send/approve/contract/deploy | User wallet signs concrete transactions requested from the reviewed ticket. | Exact value/calldata and chain action, including approval scope or deployment. | That all remaining items will succeed or the whole request is atomic. |
| Autopay hard-policy setup/revoke/withdraw | Vault owner's wallet. | On-chain configuration/delegation or its revocation; public limits and addresses. | Unbounded executor control over the owner's wallet. |
| Delegated payment | Local executor key, under previously signed vault policy. | Only what the contract accepts within that policy. | Fresh per-payment wallet approval; the allowed budget remains at risk. |

The final demo must attach real synthetic-case evidence to this ledger: original
request/answers → model proposal → checked construction → user authorization →
exact wallet/vault signing payload → submitted hash → verified result → actual
model/service/log/public disclosures. A chat statement is not that evidence.

## 11. Evidence needed to finalize this report

| Deliverable | Available starting material | Required final action |
| --- | --- | --- |
| Component descriptions/credits | This report, specifications, manifests and source links. | Freeze evaluated modes/revision, verify licenses/model pins and fill detailed component reports. |
| Five PS test classes | [system suites](../testing/suites), component unit/integration suites, firewall evaluation. | Archive runnable fixtures/configs and actual pass/fail/error/skipped results; separate deterministic tests from live model tests. |
| Design comparisons/failure analysis | Firewall evaluation and [security audit](SECURITY_ANALYSIS_CURRENT.md), older handovers. | Reproduce significant failures and compare fixes under the same conditions; reconcile historical findings against final code. |
| Resources/reproducibility | Package scripts and evaluation runbooks. | Measure hardware, CPU/RAM/disk, cold/warm latency, external calls/model tokens and setup/download requirements for evaluated modes. |
| Independence and privacy | Configurable local services, wallet/vault boundaries, masking controls. | Demonstrate provider replacement/local inference if claimed; show actual disclosure captures and debug/normal-log scans. |
| Presentation/packaging | Architecture flow above and existing UI. | Export required diagram/source, record clarification/approval/attack demos, package prescribed private repository and fix relocated links. |

This report intentionally does not turn pending runs into successful results.
Once these evidence gaps are closed, retain failure/trade-off disclosures and
replace this section's pending actions with links to the final artifacts.
