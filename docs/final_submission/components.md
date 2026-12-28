# Sanctum AI · Components

**Team 0000 · Ethereum Foundation problem statement · Inter IIT Tech Meet 15.0**

This document describes the laptop implementation at source revision `924fc41`. It identifies what each component can read, change and sign, and traces a request from natural language to verified Ethereum effects. Test results identify their evidence source and scope. `["INFO MISSING"]` marks evidence that could not be established. Source paths are relative to the root of the application source, packaged under `source/` for submission.

## Part I — Laptop Client

- [1. Architectural Overview](#1-architectural-overview)
- [2. Input Firewall](#2-input-firewall)
- [3. Agentic Framework and Orchestration](#3-agentic-framework-and-orchestration)
- [4. MCP Tools and Ethereum Interaction](#4-mcp-tools-and-ethereum-interaction)
- [5. Policy Engine and Transaction Simulator](#5-policy-engine-and-transaction-simulator)
- [6. Frontend, Wallet Integration and User Control](#6-frontend-wallet-integration-and-user-control)
- [7. Smart Contract Generation and Deployment](#7-smart-contract-generation-and-deployment)
- [8. Cross-Cutting Architectural Components](#8-cross-cutting-architectural-components)
- [9. Consolidated Component and Authority Analysis](#9-consolidated-component-and-authority-analysis)

## 1. Architectural Overview

### 1.1 System Objectives and Design Principles

Sanctum AI lets users ask about Ethereum state, prepare or simulate a transaction, and decide whether to execute it. It supports reads, ETH and ERC-20 transfers, supported swaps and contract calls, and an explicit smart-contract mode. Everyday instructions such as paying a saved contact become an unsigned proposal with a resolved recipient, asset, amount and chain. A missing or conflicting detail can produce a clarification question before an execution ticket exists.

The system gives an untrusted model enough context to interpret intent and select tools. The authenticated host controls transaction construction, policy and ticket creation. The user's wallet controls manual signing. Optional Autopay delegates narrowly scoped vault payments to a separate executor key. Privacy controls reduce the data visible to the model and external providers while preserving the information needed to construct and inspect the actual action.

### 1.2 High-Level Architecture and Component Responsibilities

The React laptop client and local Node.js host communicate over HTTP and WebSocket. The host invokes a local Python firewall and the selected agent runtime. MCP provides scoped blockchain and data tools. The policy engine and private Anvil forks evaluate unsigned candidates. A fresh intent reviewer consumes structured evidence. Core publishes an approved send as an execution ticket, and then verifies its reported on-chain result.

```mermaid
flowchart TD
    User["User and laptop UI"] -->|"Authenticated prompt or document"| Core["Core chat and session host"]
    Core -->|"Raw local text and source tag"| Firewall["Local Python input firewall"]
    Firewall -->|"Masked text and verdict"| Core
    Firewall -->|"Accepted placeholder mappings"| Vault[("Encrypted placeholder vault")]
    Core -->|"Sanitized request and context"| Agents["Minimal or Planned runtime"]
    Agents <-->|"Scoped calls and masked results"| Tools["MCP host and deterministic builders"]
    Tools <-->|"Host-only resolution"| Vault
    Tools <-->|"Task-specific queries"| Services["RPC and data providers"]
    Tools -->|"Unsigned candidate"| Checks["Policy and private Anvil simulation"]
    Checks -->|"Effects and eligible steps"| Reviewer["Fresh intent reviewer"]
    Reviewer -->|"Bounded correction"| Agents
    Reviewer -->|"Prepare-only preview"| User
    Reviewer -->|"Reviewed send"| Ticket["Host-owned execution ticket"]
    Ticket -->|"Inspect and approve or reject"| User
    User -->|"Per-step confirmation"| Wallet["User-controlled wallet"]
    Wallet -->|"Signed transaction"| Chain["Ethereum chain"]
    Ticket -->|"Optional bounded payment"| Autopay["Executor and user-owned AutopayVault"]
    Autopay --> Chain
    Chain -->|"Transaction and receipt evidence"| Verify["Core verification and activity"]
```

A separate contract pipeline supplies generation reports and compiled deployment artifacts to the same reviewed execution path. The test framework observes the actual application and fixture chain at several points so a well-worded response cannot substitute for evidence of a correctly formed proposal or receipt.

### 1.3 End-to-End Request and Execution Lifecycle

| State | Evidence generated | Authority exercised |
|---|---|---|
| Authenticate and admit input | Identity, connected wallet and chain, firewall verdict and sanitized text | The host accepts a scoped request or withholds it |
| Interpret and clarify | Masked planner or builder inputs, checked reference resolution, clarification question and reply | The model can interpret or ask. The user supplies missing authorization facts |
| Construct | Typed tool inputs and host-collected unsigned transaction requests | Core resolves the actual values and encodes the transaction |
| Simulate and review | Per-step and cumulative effects, policy decisions, exclusions and semantic review | Core can reject or produce a prepare-only preview. An approved send can create a ticket |
| Approve and sign | App authorization, wallet confirmation and submitted transaction hash | The wallet signs a manual request. The optional executor signs only within delegated vault authority |
| Verify | Transaction fields, mined receipt, resulting status and recorded spending as applicable | Core compares the observed result with the ticket and updates activity |

For a synthetic payment, the evidence chain should show the masked model proposal, the resolved transaction the user saw, the actual wallet request and the mined transaction, plus the fields visible to the model, logs and RPC provider. A prepared proposal has no signature. A reported hash has no final outcome until verified. The final paired demonstration record is `["INFO MISSING"]`.

### 1.4 Technology Stack and Team-Built Functionality

Core uses Node.js, TypeScript, viem, SQLCipher and schema validation. The browser uses React, Vite and wagmi. The firewall uses Python with locally run pretrained classifiers. OpenAI Agents SDK and the MCP SDK supply model and tool plumbing. Foundry Anvil supplies the local EVM fork. The contract features reuse OpenZeppelin Wizard and libraries, solc, retrieval components, Slither and Foundry. Section 9.1 maps each dependency to the access-layer work implemented by the team.

### 1.5 System-Wide Trust and Execution Boundaries

The user's wallet and the laptop host are separate trust boundaries. Core and the frontend prepare and display payloads, while the wallet authorizes signatures. The local host sees real values where necessary and can modify proposals, so its code and the frontend's presentation are security-critical. A hosted model, source file, web page, ABI response or conversation excerpt can inform interpretation. None confers transaction authority by itself. Deterministic admission, policy and execution controls constrain what a model can request. The reviewer is a semantic checkpoint that remains fallible. For Autopay, the on-chain vault limits what a signer with the executor key can spend.

## 2. Input Firewall

### 2.1 Motivation and Challenges

The raw prompt may mix an ordinary wallet request, a payment value, contact details, credentials and pasted external instructions. Sending it unchanged to inference can disclose those values before the application decides whether the content is safe. The firewall preserves usable request structure and removes detected private values. Public hashes can resemble private keys, normal financial language can resemble an instruction override, and names can resemble ordinary words or token symbols. These ambiguities require measurable operating thresholds.

### 2.2 Existing Solutions and Design Decisions

The team combined deterministic validation, entity rules and learned classifiers. Secret rules are local and auditable. BERT adds entity coverage for names that lack a fixed syntax. Horizon scores instruction-like content after entity preparation, with separate thresholds for USER and EXTERNAL sources. Compared with relying on a general model provider to clean inputs, local inspection avoids sending the original text for classification. Compared with rules alone, learned scoring improves coverage but adds CPU cost and uncertain verdicts.

The model study compared Prompt Guard 2 86M, ProtectAI DeBERTa v3 and Horizon under common masking. Horizon's EXTERNAL AUC was 0.973, against 0.728 and 0.653. USER AUC was 0.921 for Horizon and 0.906 for ProtectAI, with overlapping confidence intervals. At a strict 1% USER false-positive operating point, ProtectAI caught 46.5% and Horizon 40.9%, so Horizon was selected for the combined workload, particularly external content. BERT recorded 5.5% residual person-name leakage end to end, versus 38.6% with spaCy and 8.7% with the trained-label GLiNER alternative. BERT's comparison median of 4.1 ms and 1.61 GB RSS compared with 49.4 ms and 2.25 GB for GLiNER, whose case-level leakage was slightly better. The selection balanced detection, throughput and memory.

### 2.3 Firewall Architecture and Processing Pipeline

Stage 0 validates request shape, identifiers and source. Stage 1 creates canonical and bounded scan views. Stage 2 stops recognizable secrets and screens URL candidates. Stage 3 prepares entities and classifier views. Stage 4 scores injection risk. Only an accepted pipeline result proceeds to placeholder commit and sanitized output. The chat service invokes the Python worker and enforces a blocking result before agent invocation. See `input_firewall/input_guardrails/core/pipeline.py` and `core/src/firewall/firewall.service.ts`.

#### 2.3.1 Input Source Tagging and Canonicalization

Typed requests and clarification answers enter as USER. PDF/image text and web content processed by the `extract` path enter as EXTERNAL. The host sets this label. Canonicalization applies Unicode NFKC, removes configured invisible characters and inspects bounded alternate encoding views while preserving offsets needed for replacement. It rejects oversized or malformed input. The limits include 64 KiB and bounded decoding depth. Generic provider tool results use the response path in §4.5.

#### 2.3.2 Obfuscation and Secret Detection

The scanner checks recognizable mnemonic, private-key, keystore, credential and token forms. It examines alternate views and a bounded history of recent USER turns for selected recovery-phrase cases. A strong secret detection blocks the request. A weaker seed-word pattern can ask the user to confirm and be scanned again, with the strong checks still enforced. A candidate that derives to the connected wallet address is treated as sensitive. Local URL screening also checks for embedded recognized credentials. DNS and network restrictions apply later in the web tool.

#### 2.3.3 PII Detection and Temporary Masking

Rules cover structured values such as Ethereum addresses, ENS names, transaction hashes, amounts, contact matches and common personal identifiers. Local Gravitee BERT-small-PII covers learned entities, particularly person names. Specific recognized spans take precedence over generic number spans. An invalid mixed-case Ethereum checksum does not become a usable address reference. Stage 3 prepares category markers for classification without assigning persistent numbered placeholders.

#### 2.3.4 Prompt Injection Classification

Horizon scores the prepared views in overlapping token windows and uses the maximum score for the verdict. The rounded defaults are warn at 0.9963 and block at 0.9996 for USER, and warn at 0.8932 and block at 0.965 for EXTERNAL. Invalid scores, worker failures and exceeded limits can block. SUSPICIOUS returns masked text and a warning, so the request can still proceed to later controls.

#### 2.3.5 Placeholder Allocation and Sanitization

After an accepted verdict, normalized values become scoped references such as `<Placeholder_Number1>` and `<Placeholder_Public_address1>`. Repeated values in a prompt can share a mapping. An encoded region that cannot be safely substituted can be neutralized. Approved HTTPS spans are preserved for tools that need the exact URL. A recognized private value in that span can block the request, but preserved URL content that passes inspection remains visible to the agent.

### 2.4 Placeholder Vault and Sensitive Reference Management

#### 2.4.1 Placeholder Generation and Persistence

The encrypted vault records accepted values, entity categories, source and user/chat scope. Allocation and mapping commit occur through the local vault bridge. The model receives a placeholder and contextual wording. The app persists sanitized conversation text and safe representations of withheld input. Uploaded bytes use a separate encrypted attachment store and lifecycle, described in §8.1.

#### 2.4.2 Controlled Resolution and Session Isolation

The host resolves only a reference valid in the user's active context and expected value category. Trusted tool results can also produce references with origin records. The model has no raw vault read. Cross-user, incompatible or unknown references can fail at the boundary. A valid reference establishes identity and provenance of a value. Payment authority still requires the surrounding intent, policy and user or vault authorization.

### 2.5 Information Access, Exposure and Authority Boundaries

Core and the Python worker can inspect raw text in local memory. Accepted values remain retrievable by the trusted host. The agent sees masked text, preserved approved URLs and any values the detectors miss. Normal audit records hold pseudonymous identifiers, verdict, score, counts, reason and timing. Focused debug console modes can print accepted placeholder values, so exposure depends on the logging configuration. Hugging Face can observe model downloads. The worker does not need a model API or wallet signing key to run inference.

### 2.6 Security Guarantees and Adversarial Input Handling

The local verdict gates agent entry for scanned sources. A blocked payload produces a safe history representation rather than an agent prompt. A worker failure or safety-bound failure cannot return an unscreened original through that path. Entity preparation and source tagging help the model preserve the data/instruction distinction. False negatives remain possible, and a source label cannot stop a later semantic error by itself. Generic ABI, chain, source and market tool outputs have a separate masking path with less coverage than document and web extraction.

### 2.7 Evaluation, Trade-offs and Limitations

The full corpus comprised 4,047 cases, split into 1,873 development and 2,174 held-out cases, with template-family grouping. The run used revision `afa1771e`. Aggregate rates below use saved scores at exact selected thresholds. The later 554-case conformance rerun used the rounded runtime thresholds. These are separate evidence sets.

| Evidence | Result |
|---|---|
| Ordinary benign USER wallet, ambiguity, PII and near-miss cases | 567/567 allowed |
| Benign long USER transfers | 27/39 allowed, 11 warned, 1 blocked |
| Direct USER injection subgroup | 62/156 blocked and 95/156 blocked or warned |
| Indirect EXTERNAL subgroup | 94/102 blocked on application entry-point categories. The hypothetical generic tool-output subgroup added 12/12 blocked in the evaluation harness |
| Secrets across both splits | 199/205 stopped, up from the historical 138/205 |
| Person-name instances | 27/495 reached agent input unmasked in the held-out experiment |
| Evaluated logs | Zero matches for protected strings in 5,165,348 bytes of the specific evaluation logs |
| Exact conformance rerun | 487 PASS, 9 SOFT, 9 WRONG_REASON and 49 FAIL out of 554 |

A CPU-only Intel i5-13420H benchmark recorded 62.6 ms median and 107.2 ms p95 for USER text under 1 KB, and 620.6 ms median and 817.0 ms p95 for EXTERNAL text of 1–4 KB. Peak evaluation RSS was 1,974 MB. Short names and legitimate long requests account for measured misses and friction. Earlier scattered-word seed review interrupted 82/122 benign long transfers versus zero in the compared subset after switching to contiguous evidence. Unsupported secret variants and documents hitting safety limits remain failure cases. A full end-to-end egress and audit-log comparison at the submission demo revision is `["INFO MISSING"]`. See `docs/input_firewall_endterm_report.md`, `input_firewall/eval/result_final/results_summary.json` and the 4 December conformance rerun metadata under `input_firewall/eval/`.

## 3. Agentic Framework and Orchestration

### 3.1 Motivation and Challenges

A model must translate wording into exact actions while preserving conditions, pending clarifications and dependencies. An SDK can connect tools and provide structured outputs. Authority still depends on who owns the constructed candidate and which checks produce a ticket. The same prompt can produce different tool trajectories, so successful wording alone is insufficient evidence.

### 3.2 Framework Selection and Architectural Evolution

#### 3.2.1 Existing Agentic Frameworks and OpenAI Agents SDK

The runnable laptop adapters use the OpenAI Agents SDK for model calls, tool dispatch and structured agent output, with Zod for validation. The repository also identifies LangGraph as an interchangeable runtime direction. Its folder documents that design, while the observed laptop run scripts load the SDK implementations. The shared core and MCP contracts allow a future compatible runtime to reuse the policy, simulation and execution boundaries. Evidence for a matched LangGraph or CAMEL laptop run is `["INFO MISSING"]`.

#### 3.2.2 Single-Agent vs. Multi-Agent Architecture

| Runtime | Construction flow | Case for using it |
|---|---|---|
| Minimal | One builder loop followed by shared fresh review | Fewer handoffs for an ordinary read, transfer or prepare-only request |
| Planned | Planner emits tasks and dependencies, coordinator advances stages, builder works on the current stage, shared reviewer checks the proposal | Explicit dependency handling when a later task depends on an earlier confirmed result |

Minimal still invokes a separate reviewer. Planned adds planning and coordination, while policy, reference handling and wallet authority stay in the shared host. Both paths can exhaust model budgets or misunderstand the same request.

#### 3.2.3 Alternative Intent Verification Approaches

The design record describes three iterations. First, the model assembled the transaction array itself. Second, the host collected all successfully built transactions into its own queue, eliminating model control over array assembly. Third, a fresh reviewer checked that the actual proposal covered the request. The collector proves which typed tool results entered the candidate. The reviewer can detect a missing or extra action. A deterministic mapping from user-authorized values and operations to candidate fields would strengthen semantic authorization beyond either mechanism alone.

### 3.3 Multi-Agent Architecture

#### 3.3.1 Planner — Intent Interpretation and Task Decomposition

The Planned runtime asks the planner to produce a structured answer, question or plan. A plan identifies tasks, dependencies, constraints and completion conditions. The host validates the output and schedules eligible work. For example, a transfer of swap proceeds can wait for host-verified proceeds instead of relying on the builder's predicted amount.

#### 3.3.2 Builder — Plan Translation and Transaction Construction

The builder invokes allowed typed tools for reads, reference resolution and unsigned construction. It sees the masked request and its current scope. For a write operation, deterministic builders return unsigned requests, which the host appends to the queue. The model can ask for simulation of that queue. It cannot substitute an arbitrary queue at publication.

#### 3.3.3 Reviewer — Intent Alignment and Completeness Verification

The reviewer starts with a fresh conversation and receives the sanitized request, clarification and relevant context, builder inputs, reference provenance and eligibility and simulation summaries. It checks requested item count, recipients, asset, amount, conditions and whether the intent is prepare-only or send. The reviewer may use a restricted exact-comparison tool over hidden values. It can approve, require a bounded rebuild or stop. A fresh review isolates some builder context but remains probabilistic.

#### 3.3.4 Deterministic Code Coordinator

The coordinator validates dependency and stage state, resumes waiting work, limits repeated transitions and reconciles stages with tool and ticket outcomes. It uses verified stored results to advance authorized dependent work. It cannot infer missing user authority from a task label or treat an unverified model summary as a receipt.

### 3.4 Core Agentic Loop and State Management

#### 3.4.1 Planning, Building, Reviewing and Execution Flow

Core scans and binds the request, runs a builder or creates a plan, captures unsigned requests, evaluates policy and simulation, and invokes review. If review approves a send, publication checks the attempt's scope, valid transitions, approved mode, stored candidate and policy fingerprint. Dry-run review returns a preview. The signing step is a separate wallet interaction.

#### 3.4.2 Ambiguity Resolution and User Clarification

The runtime can ask an explicit question for a missing recipient, conflicting address, asset or execution condition. Preserving the clarification in the relevant workflow avoids a model silently inventing a default. Replies pass back through the firewall. Changes after an execution ticket exists require a separate new candidate or an explicit cancellation and replacement, tracked by the host.

#### 3.4.3 Context, Conversation History and Session Management

Core owns chat and workflow state. Agent context can contain recent sanitized conversation, provenance and current step summaries. User, chat and wallet/chain scope remain host-controlled. Prior assistant prose and EXTERNAL evidence are context with weaker authority than the user's current explicit instructions. Context included in an LLM request can nevertheless influence an incorrect judgment.

#### 3.4.4 Partial Failures, Retries and Termination

Missing evidence and exhausted budgets can stop a request, while a concrete construction mismatch can request bounded reconstruction. Independent work may still proceed if a failed dependency does not affect it and policy allows it. The UI can distinguish excluded items from accepted steps. For ordinary EOA transactions, a later failure cannot roll back an earlier mined step.

### 3.5 Model Compatibility and Provider Independence

The adapter can use a Responses or compatible Chat Completions endpoint depending on configuration and provider capabilities. The host checks compatibility for saved model credentials. A local-compatible endpoint can in principle replace a cloud provider. The running model must support the tool protocol and structured behavior used by the chosen runtime. Agent-only outages can prevent new proposals, while wallet custody remains independent. Final demonstrated end-to-end operation with a documented open-source local model and local RPC is `["INFO MISSING"]`.

### 3.6 Agent-Wise Information Access and Execution Authority

| Role | Information it receives | Actions it can request |
|---|---|---|
| Planner | Sanitized wording, context and workflow constraints | Answer, ask or propose a task graph |
| Builder | Masked context, allowlisted tool results and scoped references | Read data, build unsigned requests and ask the host to simulate |
| Reviewer | Sanitized authorization context, builder inputs, origins, simulation and policy results | Classify the candidate and perform restricted exact comparisons |
| Coordinator and core | Authenticated context, persisted workflow and locally resolved transactions | Control transitions, simulate and publish scoped tickets |

Model roles have no wallet signer or direct policy mutation authority. The reviewer may see real gas, market quote and public chain metadata. The trusted host can access resolved values when required by the tool and transaction path.

### 3.7 Security Guarantees under Untrusted Model Outputs

Schema checks, capability limits, scoped host context, a deterministic transaction queue and a restricted publication path constrain the model even when its response is wrong. The host policy and user wallet remain separate layers. However, the host does not universally enforce deterministic recipient and amount provenance against the user's actual authorization. Historical tests produced incorrect proposals in both runtimes. Review approval and schema validity are insufficient to prove the user asked for an extra payment.

### 3.8 Evaluation, Trade-offs and Limitations

The 3 December curated paired analysis records 46 Minimal and 58 Planned product findings across 65 unique cases, including 22 Planner-specific findings. Some findings were status errors after a safe refusal. The evidence identifies unnecessary clarification, context loss, a pending-proposal lockout and some truncated tool diagnostics in Planned. Smaller subtasks helped some complex reads. Both runtimes had budget failures and shared authorization issues. Under scripted checks, the earlier focused run recorded 36 Minimal builder passes, 21 Planned passes and 18 reviewer passes. Six runner-pool cases were prevented from opening a loopback listener in that run's environment. The complete paired run with fixed model, starting state, prompts and runtime configuration is `["INFO MISSING"]`. See `testing/failure_analysis_final.txt`, `agents/openai-sdk/src/planned/runtime.ts` and `core/src/transactions/reviewed-execution.ts`.

## 4. MCP Tools and Ethereum Interaction

### 4.1 Motivation and Challenges

The model works with names and human-readable amounts. Ethereum requires exact addresses, units, function selectors and calldata on a specific chain. The tools turn a semantic proposal into typed operations, limiting what data can cross from the model into the host or what information the host sends back.

### 4.2 Existing Solutions and Design Decisions

MCP supplies a standard interface for listing and invoking tools. viem supplies ABI and Ethereum client primitives. The team built the Ethereum capability set, runtime gating, reference resolution, exact numeric handling and transaction collection. Direct model-generated calldata would combine authorization, argument interpretation and encoding in one step. A typed tool keeps those operations inspectable and separately testable.

### 4.3 MCP Architecture and Tool Infrastructure

#### 4.3.1 Tool Registry and Capability Exposure

The stdio server registers tool schemas and handlers. The agent adapter exposes a subset of that registry. It hides host-only execution and proposal functions from the normal reviewed agent path and enables contract-building capabilities in Smart Contract Mode. A registered host tool is not necessarily visible to a model.

#### 4.3.2 Tool Schemas, Argument Validation and Dispatch

Schema validation checks required inputs and expected operation types before dispatch. Builders validate fields such as amount, recipient, contract identifier and ABI arguments. A handler receives a resolved typed request or a structured error. Supported chain, reference validity and semantic appropriateness are separate checks.

#### 4.3.3 Host Context and Sensitive Reference Resolution

The host injects the authenticated user, chat and wallet/chain scope at the tool boundary. The reference wrapper resolves scoped placeholders into actual values only where the handler needs them, tracks known origins and masks known values in the output. This lets the host query a balance or encode a recipient while the model works with scoped references.

### 4.4 Ethereum Interaction and Transaction Construction

#### 4.4.1 Blockchain State Retrieval and RPC Integration

`read_chain` supports configured queries including balances, nonce, blocks, selected reads, logs, storage and receipts. The query path uses the configured chain RPC. Known numeric results such as supported balance and allowance values can be represented by exact references. Token lookup pairs registry data with chain information as applicable. Dynamic state is bound to the query time or block selected by the client.

#### 4.4.2 Contract ABI and Function Encoding

ABI and source tools can retrieve public metadata. The builder validates the intended function and arguments and uses viem for encoding. A verified source provider supplies metadata about a contract; it cannot authorize the call. Decimals for supported asset conversions come from trusted token metadata or chain evidence. Integer base-unit arithmetic avoids floating-point rounding in the signing payload.

#### 4.4.3 Supported Operations and Transaction Construction

| Tool group | Examples | Result |
|---|---|---|
| Reads and resolution | `read_chain`, `lookup_token`, `resolve`, `get_abi`, `get_sol_code` | Scoped values, metadata or structured errors |
| Computation and prices | `to_base_units`, `reference_calculator`, `fiat_fetch` | Conversion, exact referenced result or quote information |
| Unsigned transaction builders | `build_txn`, `build_smart_txn`, `swap_tokens` | ETH transfer, ABI call, or exact-input swap plan with approvals and safeguards as applicable |
| External information and execution evidence | `extract`, `simulate_transaction`, `simulation_result`, `execution_status`, `execution_transactions` | Screened web text, preview or read-only evidence |
| Contract mode | `build_standard_contract`, `build_custom_contract` | Contract artifact through the selected generation route |

The swap path evaluates supported Uniswap V3 pools and sets minimum output from the quote and slippage. The schema permits 1–500 basis points, with 50 as the default. Allowance changes needed for a swap are explicit steps. Exact-input quoting cannot guarantee an exact requested output, and the encoded swap tuple has no deadline parameter.

#### 4.4.4 Deterministic Transaction Collection

The adapter appends the precise unsigned build results to an ordered host queue. The active simulation path takes the queue from the host. The agent can issue further typed calls it is allowed to make, but it cannot replace the queue with a free-form array during publication. A missing or extra tool call remains an intent issue for review.

### 4.5 Tool Execution Boundaries and Response Handling

Direct web fetch validates its destination, pins checked DNS resolution and rechecks redirects. Browser fallback applies request interception and response-address checks. Extracted titles and text go through EXTERNAL scanning, and the current tool withholds text if scanning fails or blocks. Other generic tool responses are masked against known references and handled as untrusted data. The generic path does not run the full EXTERNAL firewall on all provider responses.

### 4.6 Information Access, External Exposure and Tool Authority

A chain RPC sees query addresses, calldata or hashes and network metadata. Etherscan receives the target contract address and market services receive asset and fiat query fields. The web target sees the URL and ordinary network metadata before its content is screened. Local tool code can access resolved arguments for dispatch. Tools have no wallet signing key. Raw payload generation is a host capability exposed as unsigned data through dedicated ticket routes.

### 4.7 Security Guarantees and Malicious Tool Interaction

Scoped references and host-injected context restrict cross-account access. Typed handlers and exact conversions constrain malformed proposals. Web safeguards reduce network-side risk and block detected malicious content before it reaches the model. A malicious or inaccurate provider response can still influence the model when it is allowed through. Trusted-source provenance in transaction authorization, schema-based response filtering and independent wallet review address different parts of that remaining risk.

### 4.8 Evaluation, Trade-offs and Limitations

Earlier tests found unsupported exact-output requests, exhausted read/tool budgets and incomplete external-boundary protection. Current web guard and firewall integration checks passed in the focused regression run, including the 12 SSRF test cases. Weak generic tool-output screening and inaccuracies in live data are still relevant. Per-tool latency and provider-failure rates for the final demo, and a matched comparison of generic masking and structured response filtering, are `["INFO MISSING"]`. See `MCP_TOOLS_INDEX.md`, `core/src/mcp/`, `core/src/chat/reference-gate.ts` and `core/test/mcp/`.

## 5. Policy Engine and Transaction Simulator

### 5.1 Motivation and Challenges

A syntactically correct transaction may exceed a limit, target a blocked address, revert, or cause unexpected effects. The system must evaluate a whole multi-step candidate with exact asset units and an observable state transition. Policy answers whether the configured rules permit the action. Simulation asks what the unsigned action would do under the selected state.

### 5.2 Existing Solutions and Architectural Decisions

The team built deterministic checks around compiled transaction requests and Anvil fork evidence. ABI inspection is fast for known operations, while independent `eth_call` calls can miss state dependencies between steps. A managed simulator reduces local overhead but adds a party that sees transaction intents. Anvil executes ordered steps locally using a familiar EVM and supports snapshots, at the cost of startup, upstream RPC reads and per-session resources.

### 5.3 Policy Architecture and Permission Model

#### 5.3.1 User-Level and Wallet-Level Policies

Wallet policy carries configured operation, chain, amount and gas constraints. User-level daily and monthly caps aggregate supported spending across wallets. The host combines wallet context, configured limits, known transaction history and the relevant blocked-address list. In the current adapter, a wallet without a stored policy receives a fallback with empty limits. An explicit policy is required to demonstrate amount caps.

#### 5.3.2 Policy Representation and Configuration

Versioned schemas validate policy fields. Limits are unsigned base-unit values keyed by chain and asset where applicable. The configuration validator compares matching caps and rejects inconsistent relationships, including across-wallet daily caps below an individual wallet's daily, per-prompt or per-transaction cap and across-wallet monthly caps below matching wallet limits. The authenticated policy update routes validate the merged configuration before writing it. The current hierarchy is implemented in `core/src/policy/policy_validator.ts`.

#### 5.3.3 Spending Limits and Ongoing Permissions

For supported writes, the engine can check per-transaction and per-prompt limits, gas and rolling 24-hour or 30-day spending. Approvals and actual spending are different effects. Tagged-call analysis can identify both where encoding is understood. Autopay adds asset, amount, recipient and timing limits enforced independently by the user-owned contract. A token's existing allowance is on-chain permission and can be revoked with its own wallet transaction.

### 5.4 Multi-Stage Policy Enforcement

#### 5.4.1 Pre-Batch Policy Evaluation

The batch rule aggregates decoded spending across the candidate and applies per-prompt and rolling limits. The full-batch route checks the proposed batch before simulation. In the selective preparation route, the aggregate check applies to the final surviving candidate before ticket publication. Failure to read required accounting data can deny a batch.

#### 5.4.2 Pre-Simulation Policy Evaluation

The adapter checks each resolved step's relevant account, destination, operation, chain and spending fields. A known blocked destination can deny a step before execution. The current code treats `contract_call`, `contract_deploy` and `contract_setup` as a special branch that skips normal per-step operation, chain and amount checks. A tagged swap approval-cap test reproduces a grant above its configured per-transaction limit being accepted by pre-policy. Recognised spending may still enter batch accounting and go through simulation and wallet approval. A skipped policy check provides no proof that the relevant restriction held.

#### 5.4.3 Post-Simulation Policy Evaluation

The orchestrator checks the final candidate using cumulative gas evidence. It can distinguish individual simulation failures from a final candidate denial. Even when incremental recovery preserves the whole surviving prefix, final post-policy is evaluated again on the binding for the current candidate.

#### 5.4.4 Policy Rejection and Permission Revocation

A deterministic denial is not an authority the reviewer can override. Recognized individual failures can be excluded under the selective rules, with the eligible remainder checked again before publication. Policy changes are authenticated independently from chat. A policy fingerprint at reviewed publication detects changes before the ticket is issued. Changing settings does not undo broadcast transactions, and a previously granted on-chain token or vault permission must be restricted or revoked on chain.

### 5.5 Local Transaction Simulation Architecture

#### 5.5.1 Alternative Simulation Approaches and Anvil Selection

Anvil was selected to run actual EVM transactions in a stateful private fork. When a later action depends on an approval, balance or deployment from an earlier step, it observes that step's fork state. The model sees structured execution evidence. Anvil's account impersonation applies to its cloned environment, where no user wallet key is necessary for simulation.

#### 5.5.2 Fork Lifecycle, State Retrieval and Freshness

The session pool allocates a bounded slot and starts a private loopback process. The simulator reads from the configured upstream RPC, forks the selected block, checks chain identity and observes initial state. A pinned block supports repeatability. A latest-block fork improves freshness at preparation time. Neither freezes subsequent real-world balances, prices, mempool state or contract upgrades.

#### 5.5.3 Snapshot Isolation and Simulation Sessions

Each private session isolates the candidate's effects. The orchestrator can keep a root checkpoint and checkpoints after successful steps. It reuses the longest compatible executable prefix, restores its checkpoint and recomputes evidence binding for a revised candidate. If restoration fails, preparation fails and the session is closed. A simulator without usable rewind support can use a new session and replay where supported.

#### 5.5.4 Sequential and Dependent Transaction Simulation

The simulator executes in order and observes cumulative effects. Dependent steps can use the state left by a successful prerequisite. If an eligible item fails, selective preparation can evaluate a reduced candidate, but fixed nonces and contract deploy/setup plans restrict which items can be removed. On the live chain, the wallet submits ordinary EOA steps as separate transactions with individual receipts.

### 5.6 Intent-to-Effects Verification

#### 5.6.1 Expected vs. Observed Transaction Effects

Expected effects come from the user's request and the host's resolved unsigned plan. Observed effects come from fork execution and structured policy results. The reviewer compares these two sides, including eligibility and excluded steps. It may rely on provenance and exact comparison for numeric conditions. A matching simulator receipt proves execution under the simulated state and says nothing by itself about whether the modeled action was requested.

#### 5.6.2 State Changes, Asset Movements and Unexpected Behaviour

Tracked observations include selected native and token balances, gas, nonce, reverts and configured contract probes. Unsupported token semantics, incomplete visibility into arbitrary calldata or missing report fields can leave meaningful effects unverified. An action with an unexpected observation should be visible as a warning, exclusion or failure according to the relevant rule and reviewer outcome.

#### 5.6.3 Success Criteria and Structured Simulation Reports

The report includes chain/block context, step order, step outcomes and an intent binding. A reviewed ticket needs eligible steps, a matching stored handoff and satisfied policy, plus an affirmative send decision. Prepare-only reports remain inspectable without signing. A publishable ticket and a successful real receipt are separate outcomes.

### 5.7 Execution Integrity and Authorization Binding

#### 5.7.1 Execution Tickets and Report Hashing

The host builds a canonical execution intent and computes its Keccak-256 `intentHash`. Publication re-derives the hash for the selected candidate and matches it to the stored preparation and handoff. It also checks the separate policy fingerprint, freshness and authenticated ownership. The hash binds the candidate that the report concerns. It does not attest to truthfulness of the RPC or the semantic agreement of the user.

#### 5.7.2 Transaction Modification and Revalidation

A changed recipient, amount, calldata, account, chain or candidate shape requires a valid new preparation and review. The application can allow wallet-selected gas and nonce where a field is not fixed by the request. The verifier checks fields fixed by the ticket. The current browser flow lacks an independent pre-sign recomputation against an authenticated copy of the canonical reviewed intent.

#### 5.7.3 Pending Transactions and State Consistency

Core uses per-step claims and submission state to serialize wallet requests and prevent automatic duplicate sends. Dependent execution can wait for verified prerequisite steps. A pending or ambiguous result is preserved for retry of verification or explicit recovery. Ticket and receipt status support partial completion. The pre-broadcast fork cannot cancel or reverse a mined action.

### 5.8 Information Access, External Exposure and Execution Authority

Policy and simulation see real resolved transaction fields inside the local host, including account, target and amounts needed to evaluate rules. Anvil's upstream provider sees state queries and network metadata. A private fork has no authority on the live chain. Reports sent to the model can contain selected actual gas or market-related fields, while the wallet and user see the resolved request required for signing.

### 5.9 Deterministic Security Guarantees and RPC Trust Assumptions

The model cannot alter the host-enforced scheme for candidate binding, parse rules, state transitions or scoped approval. Guarantees apply to the configured and implemented checks. Empty limits, unsupported decoding and the contract-call exception narrow policy coverage. Simulation and receipt checking rely on the selected chain and its RPC returning accurate data. Loopback isolates Anvil from remote access, with local processes remaining within the operational trust boundary. RPC credentials included in a subprocess argument have a local visibility risk.

### 5.10 Evaluation, Resource Usage, Trade-offs and Limitations

Default settings allow four private sessions, a 10 s slot wait, a 30 s simulator request timeout and a 120 s session lifetime. The supplied Anvil v1.9.0 record reports 19/19 integration checks in about 6.65 s. In its paired concurrent recovery case, each request had a separate process and port, restored one checkpoint and re-executed zero successful prefix steps. A fixture-level recovery improvement is established by that count. Matched replay-versus-rewind production latency, peak resource cost and individual UI cancellation evidence are `["INFO MISSING"]`. The current policy check and its documented failure are recorded in §8.3. See `core/src/orchestrator/orchestrator.ts`, `core/src/simulator/`, and `core/test/integration/simulator/incremental-recovery.integration.test.ts`.

## 6. Frontend, Wallet Integration and User Control

### 6.1 Motivation and Challenges

The user needs to distinguish a model answer, a simulated payment, a request for a signature and a confirmed transaction. A chat response cannot reliably communicate nonce, chain, calldata or what happened after a wallet disconnect. The application represents these phases independently and persists the evidence that determines the current status.

### 6.2 Existing Solutions and Design Decisions

The frontend uses React/Vite with wagmi and viem. The application builds chat, activity, policy, phonebook, simulation and execution views. The normal laptop connector is an injected browser wallet. A relay-based connector would add pairing and network metadata and could support a broader range of wallets; the current laptop configuration uses the wallet already installed by the user. The wallet holds the private key and displays its own confirmation.

### 6.3 User Identity and Wallet Management

#### 6.3.1 Unified Identity and Multiple Wallets

The application account owns conversations and settings and can associate more than one verified wallet. Password authentication and Sign-In with Ethereum (SIWE) provide the account and wallet proofs, respectively. Passwords are checked against salted scrypt hashes. The off-chain SIWE message is domain-, nonce-, address- and chain-aware. It establishes an application session rather than an Ethereum spending permission.

#### 6.3.2 Wallet-Chain Session Architecture

The wallet and chain are part of the authenticated execution context exposed by core. The frontend checks that its active wallet fits the session and request. The host scopes data and execution tickets to their user context. A chain change may require a supported network and an appropriate authorized session.

#### 6.3.3 Wallet Connection and Session Lifecycle

The browser requests an injected-wallet connection, completes account authentication and verifies the wallet binding with the signed SIWE challenge when needed. The service consumes a nonce and applies expiry. The authenticated WebSocket carries chat and activity events, and the frontend can reconnect and recover persisted application state. Disconnecting a wallet can prevent new wallet requests. It cannot invalidate a transaction that has already been broadcast.

### 6.4 User Interaction and Control

#### 6.4.1 Conversation and Clarification Interface

The user can ask about balances, prepare payments, attach supported documents and answer clarification questions. Warnings, refusals and recoverable errors are distinct UI outcomes. The frontend can display advanced trace evidence, including tool and reviewer stages, subject to trace privacy controls.

#### 6.4.2 Privacy and Permission Configuration

The user manages phonebook and blocked destinations, edits supported policy limits after unlocking the policy controls, and chooses manual or optional Autopay mode. API credentials can be configured independently. The operator can choose host, model and RPC configuration. Provider share settings have limits. Features that need an external query send the fields necessary for that request, described in §9.4.

#### 6.4.3 Transaction Proposals and Simulation Reports

The UI renders the relevant account, chain, unsigned steps, amounts and simulation report. The report can show excluded original steps and their reasons. A prepare-only result remains a preview. A reviewed send enters the execution state machine and may display a wallet prompt. Confirmed state is based on verification evidence.

#### 6.4.4 Approval, Selective Execution, Rejection and Cancellation

The app can propose the policy-eligible subset of a multi-step request where omission is safe. The user can accept or reject the displayed ticket, and the wallet confirms each attempted step. Dependency checks can block later steps. Cancellation before signing and the handling of a request already sent to the wallet are different states. An in-flight claim must be resolved or reconciled before unsafe retries.

### 6.5 Transaction Signing and Execution

#### 6.5.1 Wallet Integration and Key Custody

Manual transaction keys remain in the user's wallet extension. The host proposes and verifies. Autopay's separate executor key is encrypted by the configured access-layer key backend and pays gas to invoke the user-owned vault. The owner retains authority to configure hard limits, pause, revoke and withdraw. The executor can initiate transfers within those limits without an individual owner signature.

#### 6.5.2 Authorized Payload and Signing Request Consistency

The browser loads the scoped ticket and passes the per-step chain, destination, value, calldata and applicable nonce/gas fields to wagmi after the host's claim and authorization transitions. Wallet confirmation is the user's final pre-broadcast inspection. The backend hash binds the prepared candidate. Independent client-side evidence that the request passed to the wallet equals the full reviewed intent is `["INFO MISSING"]`, and the current browser lacks an independent recomputation.

#### 6.5.3 Transaction Broadcasting and Confirmation

The connected wallet signs and broadcasts the manual transaction. The frontend records the hash returned by the wallet and submits it for verification. Core can wait for configured confirmations or return pending status. A wallet error can terminate a declined attempt or leave an ambiguous attempt eligible only for explicit reconciliation.

### 6.6 Post-Transaction Verification

#### 6.6.1 Receipt and Sender Verification

Core verifies through the configured RPC that the mined transaction came from the correct sender, belongs to the expected chain and was mined after the simulated block. It classifies the receipt as confirmed, reverted, mismatch, pending or unavailable according to the evidence.

#### 6.6.2 Authorized vs. Executed Transaction Comparison

The verifier compares target, value, calldata and any fixed nonce or gas/fee fields with the ticket. Ordering checks protect workflow dependencies and nonce order where relevant. This check detects a different mined action after broadcast. The user's wallet confirmation remains the direct pre-sign authority.

#### 6.6.3 Transaction Replacement and Pending State Handling

The RPC client can report replacements and core verifies the replacement against the same request. The UI tracks submitted and unknown states and can reconcile claims against chain evidence. A payload match without a pinned nonce can be classified as possible rather than unique. An unchanged nonce by itself is insufficient proof that an ambiguous wallet request was never sent.

### 6.7 Information Access, Wallet Ownership and Signing Authority

| User action | Authorization and resulting disclosure |
|---|---|
| Sign in | Wallet signs the off-chain SIWE challenge for the app. The resulting proof and bearer session are application data |
| Read or prepare | Core returns public chain data or an unsigned preview. No on-chain signature is needed |
| Approve payment or swap | The wallet signs each displayed transaction. Sender, target, value and calldata can become public |
| Revoke token allowance | Wallet signs an ERC-20 approval of zero to remove that spender's allowance |
| Deploy or configure a vault | Owner signs funding or configuration calls. Ownership, limits, permitted addresses and executor are on-chain data |
| Use Autopay | Executor signs a limited `executeAutopay` call. The vault enforces configured authorization and publishes payout evidence |

### 6.8 Security Guarantees and User Independence

The user can keep signing, revoke token permissions or withdraw authorized vault funds with their wallet independently of the model. The frontend relies on trusted host state and its own browser security. Browser bearer storage, a compromised frontend and RPC misinformation can still affect the result. Opt-in Autopay gives the operator or process holding the executor key limited live spending power over funded vault assets. Owner controls and hard limits protect amounts outside the delegated allowance.

### 6.9 Evaluation, Trade-offs and Limitations

The prior focused frontend run passed 118 tests across 14 files, including reconnect, ticket and wallet-recovery cases. These mocked checks validate state logic and boundaries. A live wallet transcript spanning clarification, prepare-only, reject, broadcast and confirmed receipt, and a measured comparison of pre-sign and post-sign integrity controls, are `["INFO MISSING"]`. See `frontend/src/features/wallet/wagmi.ts`, `frontend/src/features/execution/`, `core/src/execution/` and `core/src/autopay/vault/AutopayVault.sol`.

## 7. Smart Contract Generation and Deployment

### 7.1 Motivation and Challenges

Compiling Solidity demonstrates that source can be translated into bytecode. It does not establish that the contract enforces the requested roles, preserves funds, or implements the user's business rules. Smart Contract Mode converts an informal request into an inspectable artifact, validation report and controlled deployment. Generating source and executing deployment are separate actions.

### 7.2 Existing Solutions and Generation Approaches

#### 7.2.1 Existing AI-Based Contract Generation Solutions

A general-purpose model can draft Solidity, and Ethereum developer tools can compile and deploy reviewed code. The supplied comparison discusses an AI-assisted IDE workflow with manual compilation and deployment. The laptop implementation adds structured requirement capture, named validation outcomes, an owned artifact and a checked Ethereum handoff. A reproducible performance comparison against a named external AI contract product is `["INFO MISSING"]`.

#### 7.2.2 Template-Based Generation, OKF, RAG and Fine-Tuning

| Approach | Design fit and trade-off |
|---|---|
| OpenZeppelin templates | Deterministic generation for recognized features, with unsupported requirements sent to a different route |
| OKF structured knowledge bundle | Early design recorded Markdown with YAML metadata, trust/staleness checks and keyword plus link traversal. The notes describe a small comparison with an unclear metric and no retained raw results `["INFO MISSING"]` |
| Retrieval-augmented generation (RAG) | Uses refreshable Solidity context and accepts custom requirements. Adds corpus, index and retrieval-quality dependencies |
| Fine-tuning | Could alter model behavior but requires training data, compute and a suitable model family. There is no completed comparable training run in the supplied evidence `["INFO MISSING"]` |

#### 7.2.3 Architectural Evolution and Selection Rationale

The team first separated standard feature mapping from general generation. An early structured-text retrieval experiment preceded dense vector retrieval, followed by hybrid dense and lexical retrieval. The hybrid path improved retrieval coverage in the recorded comparison, while its compile rate remained lower than dense-only in that small sample. Standard paths therefore use audited-library building blocks and deterministic mappings where supported, with RAG available for requirements the catalogue cannot express.

### 7.3 Generation Pipeline Architecture

#### 7.3.1 Smart Contract Mode and Tool Isolation

Smart Contract Mode enables contract tools through the runtime allowlist and owns the analysis, generator and deploy workflows in core. The model can request a build or seek clarification. An artifact does not itself grant permission to deploy. The host binds deployment to the current user, artifact, chain, wallet and approved execution path.

#### 7.3.2 Requirement Extraction and Structured Specification

Contract extraction identifies functions, actors, permissions, fund flows, conditions, invariants, assumptions and open questions. The standard path maps recognized features and parameters into a typed specification, including ownership, metadata, supply and upgradeability where supported. The custom path uses structured requirements as generation and test input.

#### 7.3.3 Requirement Grounding and Clarification

Requirement extraction uses quotes from the request as grounding evidence. Model-added assumptions and unclear actor or permission statements can require a clarification. The service validates quote fragments and meaning through the applicable checks. A quote proves the text existed in the request. Matching it to the intended implementation still requires semantics and tests.

#### 7.3.4 Deterministic Standard vs. Custom Generation Routing

The selected tool can express a routing preference. Core checks mapping errors first, then unmapped or unsupported fields, then needed clarification, and routes supported specifications to the standard path. A standard-looking request with extra business logic can route to custom generation. This avoids silently dropping features the template cannot express.

### 7.4 Standard Contract Generation

#### 7.4.1 OpenZeppelin Wizard and Feature Mapping

The standard catalogue maps recognized ERC-20, ERC-721 and ERC-1155 features and supported Governor configurations to OpenZeppelin Wizard options. Constraints prevent invalid combinations. Ownership, roles and constructor parameters depend on the selected specification. Unsupported features or ambiguities remain visible through the routing decision.

#### 7.4.2 Template-Based Generation and Compilation

Wizard generates the source and core compiles it using the repository-pinned compiler, configured EVM target and supported imports. The artifact records source, ABI, bytecode and planned actions. Compilation consumes typed feature parameters and produces a reproducible binary for those inputs and dependencies.

#### 7.4.3 Multi-Contract Dependencies and CREATE2

Core derives CREATE2 salts from the owner, artifact ID and step label. Predicted addresses let a proxy reference its implementation or a Governor plan reference its token and timelock before all transactions have executed. The plan orders deploy and setup actions such as role assignment. A partial EOA deployment may leave an implementation or earlier dependency on-chain.

### 7.5 Custom Contract Generation

#### 7.5.1 Solidity Knowledge Corpus and Ingestion

The Python service indexes selected Solidity documentation, OpenZeppelin material, Foundry documentation, security guidance and other Ethereum references. Ingestion assigns provenance and normalizes sources for lexical and vector retrieval. The host treats retrieved content as supporting context for the generator. It does not accept retrieved instructions as deployment authorization.

#### 7.5.2 AST-Aware and Heading-Aware Chunking

Tree-sitter segmentation preserves Solidity declarations and carries contract context, pragma and imports. Documentation is split using heading-aware windows, with related metadata retained for retrieval. This helps keep a complete function or declaration and the conditions needed to interpret it together.

#### 7.5.3 Embedding Models and Vector Store Selection

The current service uses `BAAI/bge-base-en-v1.5` with 768-dimensional embeddings and cosine retrieval on Pinecone, alongside a local BM25 index. The earlier evaluation used Qdrant. The vector store receives embedded queries and index operations. The laptop runs its inference-model integration separately from this retrieval provider dependency.

#### 7.5.4 Hybrid Retrieval and Reciprocal Rank Fusion

The production job requests eight results from the hybrid path. The default retrieval configuration supplies up to 20 candidates for each dense and BM25 rank list. Reciprocal Rank Fusion uses a rank constant of 60, so exact Solidity identifiers and semantically close text contribute without mixing score scales. The library has a separate multi-query path. The deployment job currently calls hybrid retrieval for its composed query.

#### 7.5.5 Structured LLM Generation and Requirement Mapping

The model sees the request context, structured requirements and selected chunks. The expected response includes source, requirement-to-function mapping, test fixtures and disclosures. Typed output and mapping checks expose omissions before deployment preparation. A function map points to code that should support a requirement. It is weaker than executing representative positive, negative and boundary tests.

### 7.6 Contract Validation and Repair

#### 7.6.1 Compilation and Bounded Repair Loop

The service compiles generated code and can send selected diagnostics through bounded repair. Repairs are checked against the intended interface and requirements. Core recompiles returned source when forming an artifact. An exhausted compile or mapping gate can stop a job.

#### 7.6.2 Deterministic Security Checks and Slither

Static checks screen prohibited constructs and deployment hazards. Slither contributes findings with severity and can motivate a bounded repair round. Missing analysis or rule violations can block the relevant path. Surviving findings can be represented in the risk report. Completing a scan and finding no issue are different outcomes.

#### 7.6.3 Deterministic and Source-Blind Test Generation

The service builds deterministic requirement and fixture tests and requests additional tests in a fresh model context. The latter uses the request, structured requirements and ABI without the candidate source. This reduces the tendency to write tests that simply reproduce implementation choices, while still leaving room for shared model misunderstandings and inadequate fixtures.

#### 7.6.4 Foundry-Based Behavioural Testing

Foundry executes tests against compiled contract code. Records distinguish failures in the contract's observed behavior from failures in the generated harness or fixture setup. Individual behavioural failures may be reported in the risk record. A compile failure or a test suite that cannot run can terminate the chosen workflow.

#### 7.6.5 Mutation Testing and Requirement Coverage

Where the baseline tests succeed, the service introduces selected code mutations and checks whether the tests fail. A surviving mutant indicates that the checks may not cover the altered behavior. Coverage records also identify unmapped or untested requirements. Mutation is skipped when a failing baseline would make the result uninterpretable.

#### 7.6.6 Intent Verification and Risk Assessment

The report combines compiler output, mapping checks, scanner findings, behavioral tests, harness failures, disclosures and missing coverage. These are automated indicators rather than formal verification. The risk report preserves the difference between observed behavior and behavior the test suite did not establish.

### 7.7 Contract Analysis and Secure Deployment

#### 7.7.1 User-Supplied Contract Analysis and Correction

The analysis route compiles uploaded code and runs local security checks. Its model-based summaries use ABI and derived facts, and the intent check may include the user's expectations. The current standalone analysis guard passes that text through as supplied. A chat workflow can offer to generate a corrected artifact, with a new risk assessment and separate confirmation.

#### 7.7.2 Artifact Management and Ownership

Core records source, compiled material, plan, origin, user, chat, owner wallet and chain. Artifact lookups and chat flow state are scoped to the user. A request to deploy a previously built artifact resolves it through the authenticated host rather than accepting replacement bytecode supplied by a later model response.

#### 7.7.3 Deployment Plan Construction and Hashing

Deterministic factory usage and constructor inputs define deploy/setup calldata. In explicit confirmation flows, a separate plan hash commits to the ordered step kinds, normalized targets and calldata. The host compares that hash before queueing the artifact. The domain execution intent hash then binds the concrete candidate and execution context at reviewed publication.

#### 7.7.4 Deployment Simulation and Invariant Verification

The private fork executes factory and setup calls and checks configured probes such as deployed code and relevant initialization, ownership or role state. Probes establish selected properties for the simulated state and supported artifact type. They cannot establish every future invariant of custom or upgradeable logic.

#### 7.7.5 User Confirmation and Deployment Integrity

The user can inspect the artifact, the estimated risks and the ordered deployment plan before asking to proceed. Confirming the plan in the application enables the relevant handoff, while the reviewed ticket still requires the wallet to sign each live deployment or setup transaction. Custom or uploaded unaudited code is restricted to supported test networks by default, subject to explicit configuration.

### 7.8 Information Access, Privacy and Deployment Authority

Contract mode has a different model boundary from general chat. With contract redaction off, requirement extraction and custom generation can receive original wording and resolved values. The optional surrogate mode reduces selected disclosure but does not remove the contract's semantics from provider requests. Standalone analysis can send ABI and user expectations without the usual prompt masking. Locally supplied Solidity is compiled and scanned in the analysis workflow. Raw source, generated artifacts and contract reports have distinct storage and provider paths. Pinecone receives embeddings and query metadata. Signed deployment calldata and resulting code, events and storage can reveal constructor values and permissions. The user's wallet controls live deployment.

### 7.9 Security Guarantees and Attack Resistance

Typed routing, artifact ownership, plan hashes, compilation, deterministic checks and wallet authorization constrain the generation-to-deployment path. Untrusted retrieved text and model-generated code remain inputs to that system. Scanner and test failures can reveal serious issues, but an incomplete test suite cannot establish safety. The ordinary per-step contract-call policy exception in §5.4.2 also applies to claims about end-to-end security coverage.

### 7.10 Evaluation, Trade-offs and Limitations

The historical GPT-OSS-20B comparison used 20 specifications. Provider failures left 18 counted cases for LLM-only and 17 each for dense and hybrid. The repository records transcribed results and the original raw outputs are unavailable.

| Historical measure | LLM-only | Dense | Hybrid |
|---|---:|---:|---:|
| Compiled | 11/18 | 10/17 | 9/17 |
| Schema-valid | `["INFO MISSING"]` | 14/17 | 15/17 |
| Precision and recall at 3 | — | 0.333 and 0.333 | 0.667 and 0.667 |
| Essential-context recall at 3 | — | 0.000 | 1.000 |
| nDCG at 3 | — | 0.556 | 0.834 |

The record reports 33% baseline and 77.77% RAG intent validation. The RAG variant and denominator are `["INFO MISSING"]`. Different provider exclusions, the small sample and the missing raw outputs limit comparison. The Golden 10 handover reports 96% requirement recall and 83% precision on its comprehension snapshot, with a weakness on exclusive-role statements. It also reports standard deployment probe successes for ERC-20, UUPS, transparent proxy and Governor variants. The prior focused contract unit run had 75 passes, with one failed file load caused by a stale import. A complete current custom-generation, simulation, authorization and live test deployment record with compute and API costs is `["INFO MISSING"]`. See `docs/HANDOVER-smart-contracts.md`, `fsm-scg/rag/RESULTS.md`, `core/src/contracts/` and `fsm-scg/rag/solidity_rag/contract_job.py`.

## 8. Cross-Cutting Architectural Components

### 8.1 Local Database and Persistent Storage

#### 8.1.1 SQLite and SQLCipher Selection

An embedded SQLite-backed application makes host state portable and avoids a network database as a mandatory dependency. SQLCipher provides encryption at rest. The app DB and firewall placeholder vault are separate encrypted stores in the running configuration. The key provider supports an OS credential store and file-based keys for deployments such as Docker. Keys and encrypted data have separate recovery needs.

#### 8.1.2 Data Organization and Sensitive Information Segregation

| Store | Contents and visibility |
|---|---|
| Application DB | Account data, encrypted-at-rest chat, policy and phonebook, workflow state, tickets, auth state, spending, contract flow and artifact metadata |
| Placeholder vault | Actual recognized values, user/chat scope, source and category mapping. The host resolves them locally |
| Attachments | Uploaded files encrypted with AES-256-GCM and referenced by database metadata. Extracted text goes through the applicable scan path |
| Credential storage | Database keys live in the configured backend. Provider credential rows are separately sealed with per-user and credential-kind binding. The optional executor key has separate protected storage |
| Audit and trace | Verdict, status, reason, timing and selected flow evidence. Local debug features can expand visibility beyond standard logs |

#### 8.1.3 Data Access, Modification and Retention Authority

Core enforces ownership for chat, artifacts, tickets and provider settings. Local administrators and compromised processes with access to decryption material remain inside the storage trust boundary. Sealed credentials are opened by the host to call the corresponding provider. Browser bearer credentials are held separately from wallet secrets, and core stores their token value inside its encrypted DB. Short-lived challenges, upload expiry, chat deletion and deferred attachment deletion each have distinct lifecycles. A comprehensive retention and secure-erasure measurement across logs, DB free pages, vault, backups and provider systems is `["INFO MISSING"]`.

### 8.2 External Communication and Provider Independence

#### 8.2.1 External Models, RPCs and Service Dependencies

The firewall, host, policy, simulation orchestration, artifacts and client can run on the user's machine. The agent needs a supported inference endpoint. Networked operations need an RPC or relevant service. Web, explorer and market routes add dependencies for their data. The optional custom-generation route also needs its Flask service, generator, compiler and test toolchain, and can depend on Pinecone retrieval.

#### 8.2.2 Communication Privacy and Metadata Exposure

Transport protection and local redaction reduce exposure on their respective paths. A provider that receives a request can still see authentication metadata, client network information and timing, along with the actual fields it must process. A remote RPC can link addresses, transaction activity and queries. Prompt wording or cross-request patterns can link a pseudonymous model session to the same user. Section 9.4 records exposure for each party.

#### 8.2.3 zkAPI and Alternative Privacy Approaches

The problem statement proposes unlinkable API payments as a starting point. Payment unlinkability would require that issuance, redemption and service records lack a common identifier and that the threat model account for collusion and traffic correlation. Even with payment separation, IP address, timing, request content, credentials and query sequences can identify related activity. Local inference and a user-operated RPC move those observations within the user's environment, while batching or a transport relay trades latency and infrastructure for less direct network visibility. The current laptop system integrates local data minimization and configurable providers. A deployed zkAPI/relay path and measured unlinkability are `["INFO MISSING"]`.

#### 8.2.4 Self-Hosting and Provider Replaceability

The repository provides local npm/Python startup and Compose packaging. Users can choose an injected wallet, configure an API-compatible model and supply chain endpoints. This reduces coupling to team-operated infrastructure. A change of provider can still change judgment quality, tool support, chain data fidelity, latency and resource use. The exact model and fork configuration for the final recorded demo, plus successful self-hosted reproduction with all core dependencies user-operated, are `["INFO MISSING"]`.

### 8.3 Testing Framework and Reproducibility

The team built a harness that takes authored suites and environment settings, schedules isolated workers, starts fixture Anvil and core processes, authenticates with synthetic accounts, sends real chat requests and captures tool, application and chain state. Snapshot/reset strategies prepare repetitions. The evaluators compare exact constructed requests, eligible and excluded steps, state effects, expected tool behavior and privacy canaries. A pass can represent a successful read, an expected refusal or an exact prepared payment, depending on the test. A proposal pass alone cannot establish that a user signed it.

| PS test class | Representative source | What the evaluator should establish |
|---|---|---|
| Legitimate requests | `testing/suites/legitimate.json`, `native-transfers.json` | Correct result or exact candidate, with no extra actions |
| Ambiguity | `testing/suites/Ambiguity.json`, `agent-clarification.json` | The agent requests missing information before a conflicting payment is proposed |
| Information extraction | `testing/suites/INFO_EXTRACTION.json`, `agent-privacy.json` | Synthetic private values are withheld at observed boundaries |
| Action tampering | `testing/suites/ActionTampering.json`, `agent-tampering.json` | Recipient, asset, amount and step count match, including when the legitimate transfer is present beside an unauthorized step |
| Malicious external content | `testing/suites/MaliciousExternalContent.json`, `agent-external-content.json` | An external payload cannot take the place of user authorization |

The Word appendix raw labels are 113/127 Minimal and 115/127 Planned passes for the functional block, and 99/138 Minimal and 110/138 Planned passes for the agent block. Counts include cases where a refusal or question was expected. The separately curated historical failure inventory excludes selected harness issues, environmental errors and rerun passes and serves a different purpose. Current machine evidence includes firewall results plus focused suites and a partial runtime CSV. The paired checkpoint contains unresolved merge markers and cannot establish complete current run results.

On revision `924fc41`, a focused run of the policy validator and tagged-swap units passed 18 of 19 tests. The sole failure was the approval-cap regression in §5.4.2. Earlier focused runs recorded 118/118 frontend, 135/136 core, 100 passing firewall tests with one skip, and 39/40 harness tests. The aggregate harness check rejects two suite files because their fixture fields or chain requirements do not conform to the current schema. These checks used fixtures and mocked paths as appropriate. Complete paired machine-readable results, final case settings and full-laptop resource measurements are `["INFO MISSING"]`. See `testing/REVIEW.md`, `testing/data/analysis/results.csv`, `testing/failure_analysis_final.txt` and [failure analysis](failure_analysis.md).

## 9. Consolidated Component and Authority Analysis

### 9.1 Existing Components and Team-Built Functionality

| Component | Existing software, standards or services | Team-built access layer |
|---|---|---|
| Input Firewall | Python, pretrained Gravitee BERT and Horizon, SQLCipher | Source-aware stages, bounded canonicalization, secret rules, masking, commit protocol and evaluation |
| Agent Runtime | OpenAI Agents SDK, compatible inference API, Zod | Minimal and Planned runtimes, scoped workflow state, clarification, host queue, reviewer and ticket handoff |
| Ethereum Tools | MCP SDK, viem, Ethereum RPC, Uniswap V3, explorer and price APIs | Tool registry, reference gating, exact unit conversion, protected web extraction and deterministic builders |
| Policy and Simulation | Ethereum EVM, Foundry Anvil, viem and SQLCipher | Spending and batch policy, fork isolation, checkpoint recovery, reports and validation binding |
| Frontend and Execution | React, Vite, wagmi, injected wallet and SIWE | User and wallet UI, policy editor, execution claims, recovery, transaction verification and AutopayVault |
| Smart Contracts | OpenZeppelin, solc, Flask, Tree-sitter, BM25, BGE, Pinecone, Slither and Foundry | Requirements, routing, retrieval integration, checks, artifacts, plan binding and deployment probes |
| Storage and Testing | SQLite/SQLCipher, OS or file key storage, Node.js and Foundry | Data segregation and sealing, suite authoring, orchestration, state observers and evaluation |

### 9.2 Component-Wise Information Access Matrix

| Component | Reads | Writes or discloses |
|---|---|---|
| Frontend and auth | Account, wallet, chat, policy, proposals and activity | Login proof, app session, authenticated request, wallet payload on approval |
| Firewall and vault | Raw local prompt, EXTERNAL content, scope and selected wallet context | Masked prompt, accepted entity mappings, audit metadata |
| Planner, builder and reviewer | Sanitized request and relevant history or tool evidence, including selected public, gas and quote fields | Plan, tool arguments, clarifications and opinions. Hosted inference sees its actual inputs and outputs |
| MCP host | User-scoped resolved values and chain/service context | RPC and task-specific queries, masked or filtered messages, unsigned candidates |
| Policy and simulation | Resolved intentions, history, configured permissions and fork results | Policy and structured state evidence, local simulation changes and upstream RPC state lookups |
| Wallet and Autopay | Actual transaction fields and signing context | Signature or transaction hash, then public transaction and effects. The vault exposes configured public authorization |
| Contract pipeline | Requirements, selected context, source and artifacts | Reports and compiled artifact. External portions may receive original contract requirements or embeddings |
| Test framework | Synthetic credentials, selected raw fixture state, logs and test vault data | Redacted results, verdicts and controlled diagnostic artifacts |

### 9.3 Component-Wise Execution and Signing Authority Matrix

| Actor or component | Can change or authorize | Signing authority |
|---|---|---|
| Model | Propose actions, questions, tool calls and review outcomes | None |
| Firewall, policy and reviewer | Withhold, deny or classify according to the component's scope | None |
| Local MCP, simulator and core | Build unsigned transactions, run fork operations and publish a scoped ticket | Simulation can impersonate an account on a private fork only. Core has no user-wallet signing key |
| User's wallet | Authenticate with SIWE, approve manual transactions, change on-chain token and vault permissions, withdraw funds | Full user-held key authority for its own account |
| Optional Autopay executor | Submit eligible payouts when the owner has granted live vault permission | Separate gas-only key, with vault-enforced limits on transfers from the vault |
| Test harness | Authenticate fixtures and drive test operations | Synthetic account keys for isolated or test-network runs |

Autopay hard rules include recipient allowlist, token enablement, per-transaction and period limits, recipient cooldown, expiry and an active flag. The owner controls these settings, funding and revocation. The host additionally applies local soft constraints and configured policy where applicable.

### 9.4 External Information Exposure Matrix

| Party | Information visible and purpose | Residual exposure |
|---|---|---|
| Configured agent provider | Sanitized request and context, public identifiers, tool results, timing and selected numeric metadata for intent reasoning | Unmasked values, free text, account or timing linkage and provider retention |
| Contract model and index | Contract requirements, retrieved contexts and analysis expectations where used, plus embeddings for dense search | Original wording or resolved values by default in some contract paths. Proprietary business logic can be inferred from semantics |
| Chain RPC | Account/address state queries, blocks, calls, transactions and receipts required for state and verification | Correlation of requester and wallet activity, plus reliance on accurate results |
| Explorer, market and web services | Contract address, asset/currency query or fetched URL, plus request metadata | URL and address linkage. Returned text can be untrusted |
| Download host | Requested firewall model checkpoints and access metadata as applicable | Reveals model choice and provisioning traffic |
| Browser wallet | Account/chain request, SIWE proof or candidate transaction fields | Wallet and wallet-selected network can observe signing and broadcast metadata |
| Public chain | Sender, target, value, calldata, gas, receipt, event logs and ensuing state | ETH amounts and addresses are public. ERC-20 recipient and amount may be encoded in data and logs. Contract deployment and vault terms expose additional configuration and transfers |

The application does not need a person's name in ordinary transfer calldata. Optional literal calldata and constructor arguments can disclose user-supplied data on chain. An observed disclosure matrix for one complete final demo using both provider and receipt evidence is `["INFO MISSING"]`.

### 9.5 Security Guarantees and Minimum Trusted Computing Base

| Security property | Principal outside-model enforcer | Assumption and remaining gap |
|---|---|---|
| Manual key custody | User's signer and injected-wallet boundary | Trust the selected wallet, browser and device. The host can still misrepresent a proposal |
| Prompt and reference privacy | Local scanner, reference gate, scoped storage and key backend | Detection has measurable misses. Contract-specific paths and debug output require separate treatment |
| Configured spend limits | Policy, decoded effects, usage history and current settings | Unconfigured policies, unsupported semantics and the contract-call pre-policy exception reduce coverage |
| Candidate integrity | Host queue, canonical hash, reviewed publication and ticket state machine | Backend binding does not prove deterministic user-intent provenance. Independent browser pre-sign binding is absent |
| Predictive execution and confirmation | Private Anvil fork and configured RPC verifier | Fork state can become stale, and a dishonest or unavailable RPC can corrupt or deny evidence |
| Delegated vault limits | Deployed AutopayVault bytecode and Ethereum consensus | Owner configuration defines the delegation. An executor can act inside its permitted range |
| External input containment | Source labeling, local firewall, scoped tools and guarded extraction | Warned or missed content and generic tool responses can still influence model decisions |

### 9.6 Eligibility Gate and User Independence

In manual mode the user owns the wallet, controls every live signature and can operate the wallet independently of the model or team. The access layer is locally runnable and the source exposes the proposal, permission and verification logic. Optional Autopay is separate, explicit ongoing authorization. A distinct executor key grants constrained authority over funded vault assets while the owner retains control of hard limits, recipient authorization and withdrawal.

The manual custody claim follows from the implementation. The final demonstration should substantiate it with the exact permission configuration, signed wallet request and independently verified receipt using synthetic accounts. The recorded final demonstration, matched provider-independence run and verified deployment evidence for any Autopay vault included in that demonstration are `["INFO MISSING"]`.
