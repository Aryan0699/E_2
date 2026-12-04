# End-Term Report — Index

> Team 0000 — Access Layer for AI and Ethereum Wallets ("Sanctum AI").
> All documents in this folder were written for the end-term submission. Markers `["INFO MISSING"]` flag facts that
> could not be established from the repository or the team's records.

## 1. Files and reading order

| File | Purpose | PS-required file |
|---|---|---|
| `README.md` | Setup, dependencies, resource usage, how to run tests | → `docs/README.md` |
| `components.md` | Existing components vs built functionality; information access and signing authority of each | → `docs/components.md` |
| `failure_analysis.md` | Reproduced failures, technical reasons, fix comparisons, remaining weaknesses | → `docs/failure_analysis.md` |
| `01_system_overview.md` | Objectives, architecture, life of a request, trust boundaries, evolution | supporting |
| `02_input_firewall.md` | Secrets, PII masking, injection classification, placeholder vault; 4,047-case evaluation | supporting |
| `03_agent_orchestration.md` | Minimal vs planned runtimes, reviewer, clarification, budgets; architecture comparison | supporting |
| `04_mcp_tools_and_ethereum_interaction.md` | 19 MCP tools, reference gate, host queue, exact conversion, swaps, SSRF guard | supporting |
| `05_policy_simulation_execution.md` | Policy engine, fork simulation, intent-to-effects, binding, post-mining verification | supporting |
| `06_frontend_wallet_user_control.md` | Explain/prepare/sign, approval card, signing runner, auth, Autopay v2 | supporting |
| `07_smart_contracts.md` | Template-first contract generation, RAG, validation, deployment | supporting |
| `08_storage_and_external_communication.md` | Encrypted storage, logs, exposure matrix per external party, independence | supporting |
| `09_security_privacy_eligibility.md` | Threat model, layer-by-layer guarantees, rubric answers, eligibility gate | supporting |
| `10_testing_framework_and_results.md` | Harness, suites mapped to PS categories, results, reproduction | supporting |

Suggested reading: `01` → `09` → `failure_analysis.md` → component reports as needed.

Each component report follows the same structure: **1 Motivation and Challenges · 2 Design Decisions · 3 Architecture
and Implementation · 4 Information Access and Authority · 5 Security Guarantees · 6 Evaluation and Limitations.**

## 2. Traceability — PS demonstration points

| PS requirement | Where answered |
|---|---|
| User control: run, inspect, keep using without a required provider | 06 §2, 08 §3.7, 09 §6, README |
| Understanding the request; clarification | 03 §3.2–3.3, 06 §3.2, 07 §2.3 |
| Explain vs prepare vs sign; signed = authorised; spending limits; ongoing permissions | 06 §2.1, 05 §3.2–3.7, 06 §3.6 |
| Protect private information (model inputs, external requests, logs, public data) | 02, 08 §3.3–3.5, 09 §2 |
| Malicious inputs (websites, documents, tool responses) | 02, 04 (extract, SSRF), 09 §4, failure_analysis G1/G3/G4/G15 |
| Show what the model proposed / user authorised / was signed / reached external parties | 01 §4 |
| Tests: legitimate, ambiguity, information extraction, action tampering, malicious external content | 10 §4–5 |
| Existing components vs built; each component's access and signing authority | components.md |
| Failures, reasons, fix comparison, remaining weaknesses | failure_analysis.md |

## 3. Traceability — evaluation rubric

| Rubric item | Primary sections |
|---|---|
| **Eligibility gate** (no team-held keys, no unchecked server signing) | 09 §6, 06 §2.5 & §3.6, components.md §3–4, failure_analysis A11 |
| **Privacy (15)** | 02, 08 (exposure matrix §3.4), 09 §6, failure_analysis A6–A8, C3–C4, G15 |
| **User control & independence (20)** | 06, 08 §3.7, README, 03 §2.1 (provider presets incl. local models) |
| **User intent & signing permissions (20)** | 03, 04, 05, 06 §2.1, 10 §5 (legitimate-task pass rates) |
| **Resistance to attacks (20)** | 02, 04, 05, 09 §4, 10, failure_analysis Part B |
| **Reproducibility & failure analysis (15)** | failure_analysis (Parts A–E), 10 §6, README §6, 02 §6.6, 05 §6.4 |

## 4. Paths

Code paths in the reports are relative to the repository root of the project (`core/`, `agents/openai-sdk/`,
`input_firewall/`, `frontend/`, `fsm-scg/rag/`, `testing/`). When the repository is restructured into the submission
layout (`source/`, `tests/`, `docs/`), prefix them with `source/`.
