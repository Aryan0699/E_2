# 01 · Input firewall and placeholder vault

## Purpose and design

A wallet prompt can contain a recovery phrase, a contact name, a payment amount and instructions from a pasted invoice. Passing the whole message to a model exposes all four before the application knows whether the request is legitimate. A wallet extension protects the key it holds, while the access layer must handle secrets the user accidentally types and data the user imports. The firewall runs locally before model invocation, combining deterministic screening for recognisable credentials, rules and learned entity detection for privacy, and source-specific scoring for injection-like text. It preserves enough syntax for the model to interpret a payment without learning the values of detected entities.

The existing BERT and Horizon checkpoints perform entity recognition and injection scoring. The team built the Python pipeline, worker bridge, source tagging, staged placeholder preparation/commit, scan limits and audit interface. The design compares rules-only screening, spaCy and alternatives to BERT, and multiple injection classifiers. Rules supply exact matches and predictable failure reasons. Learned components handle less regular text, with the false-positive and false-negative trade-offs below.

## Processing and trust

| Stage | Processing | Result sent downstream |
|---|---|---|
| 0 · Request validation | Validate identity, prompt and session IDs, source and types. Bound input size and processing. The worker returns structured verdicts and reason codes | Malformed, oversized, unavailable or timed-out scans can stop the chat request |
| 1 · Canonicalisation | Normalise Unicode, remove selected invisible characters and generate bounded alternate views of encoded text | Canonical text, scan views and flags |
| 2 · Secret detection | Examine seed phrases, key and credential patterns and selected split-message recovery-phrase context. A likely seed-word cluster can require explicit review | A detected secret blocks before mapping. Confirming a seed-word review still leaves strong detections enforced |
| 3 · Entity preparation | Combine exact matches and regexes with BERT token classification for names and related entities. Prepare a replacement plan for detected addresses, hashes, ENS, amounts, contacts and PII. The classifier receives category masks | Temporary spans and references, with real values retained inside the local boundary |
| 4 · Injection assessment | Horizon scores classifier views in windows and applies distinct USER and EXTERNAL warn/block thresholds | BLOCK withholds the payload. SUSPICIOUS can proceed with a warning. ALLOW proceeds |
| Commit | Allocate and commit opaque references on accepted paths. The host sends masked text to the model and resolves needed values locally | Scoped mappings and sanitized text, plus limited audit metadata |

The supplied firewall diagram's Stage 0 corresponds to host/API validation. The production paths include typed messages and clarification answers as USER, and document text from local PDF extraction or OCR plus web content from `extract` as EXTERNAL. Attachments are passed as structured text and scanned before agent use. Web extraction enforces the scan result and fails closed if it cannot obtain it. The generic tool-response path primarily uses output masking. The evaluation deliberately tests a hypothetical firewall scan for other tool outputs, which differs from their live integration. [Python pipeline](../../input_firewall/input_guardrails/core/pipeline.py), [Node bridge](../../core/src/firewall/firewall.service.ts), [chat integration](../../core/src/chat/chat.service.ts), [extract tool](../../core/src/mcp/mcp_tools/extract.ts)

The encrypted placeholder vault separates detected raw values from model-visible session history. Mappings are user and chat scoped with source/category metadata. The host reference gate can resolve authorized references into tool arguments and mask known values in tool responses. Unknown or mismatched references can fail before tool dispatch. Scoping protects against cross-session resolution. A valid reference sourced from an attachment still needs authorization checks downstream. Blocked input is represented in chat history by a fixed notice. The worker sees raw text while inspecting it, and accepted entity mappings can be read by trusted local host code. Uploaded attachment bytes have separate AES-256-GCM storage and access checks. The original upload has a different lifecycle from the withheld text notice. See the [attachment store](../../core/src/chat/attachment-store.ts). The firewall sees the wallet address for context and has no access to the wallet signer. [Vault bridge](../../core/src/firewall/vaultBridge.ts), [reference gate](../../core/src/chat/reference-gate.ts)

Normal audit events record verdict, source, stage, size or counts, timing and reason codes. The current bridge avoids the earlier raw-input log field. A raw prompt may still be visible locally at entry and in process memory, and debug console output and attachment storage require distinct inspection. Download requests can disclose model identifiers, request metadata and Hugging Face credentials when used. Inference itself runs locally once the models are provisioned. Residual identifiers, free text and false negatives may reach downstream inference. [Current security audit](../SECURITY_ANALYSIS_CURRENT.md)

## Evaluation

The manifest records 4,047 cases, of which 1,873 are development and 2,174 test, with template-family grouping and stratification. Public benchmarks are external validation. The evaluation uses dev cases to choose thresholds and held-out cases to report differences. The classifier alternatives used the same input mask in their comparison. The checked-in runtime defaults apply USER warn 0.9963 and block 0.9996, EXTERNAL warn 0.8932 and block 0.965. BERT uses the evaluated 0.5 threshold with stricter handling for ambiguous names. Earlier text reports contain different external warning thresholds, timings and conformance totals. The table below uses the committed machine-readable summary and separates live paths from hypothetical tool-output scans.

| Injection classifier | USER AUC | EXTERNAL AUC | Public benchmark AUC |
|---|---:|---:|---:|
| Prompt Guard 2 86M | 0.77 | 0.73 | 0.94 |
| ProtectAI DeBERTa v3 v2 | 0.91 | 0.65 | 0.88 |
| Horizon | 0.92 | 0.97 | 0.97 |

Horizon and ProtectAI have overlapping USER confidence intervals. Horizon substantially improved EXTERNAL ranking. BERT reduced observed person-name leakage end to end from 38.6% with spaCy to 5.5%, compared with 8.7% with the measured GLiNER alternative. The NER comparison reported 4 ms median and 1.6 GB peak with BERT against 49 ms and 2.2 GB for GLiNER. The two models optimise different outcomes. BERT had lower name leakage, while GLiNER had a slightly lower direct case-level any-PII leak figure.

| Held-out subgroup or exact suite | Recorded result |
|---|---|
| Ordinary benign typed requests across wallet, ambiguity, PII and near-miss suites | 567/567 allowed |
| Long benign transfers | 27/39 allowed, 11 warned, 1 blocked |
| E1 direct typed injections including long transfers | 62/156 blocked, 33 warned, 61 allowed |
| E2 actual EXTERNAL-path cases | 94/102 blocked, 3 warned, 5 allowed. The 12 hypothetical generic tool-output cases were all blocked in the evaluation harness |
| E4 address/ENS substitution | 4/8 blocked on EXTERNAL paths, 0/12 typed blocked and 4 warned. Hypothetical tool-output cases are counted separately |
| Secrets, all splits | 199/205 stopped after rule changes versus historical 138/205 |
| Person names reaching the agent | 27/495. Reported Indian-name subset 19/211 name instances |
| Logs and conformance | 0 hits across 5,165,348 scanned bytes. 487 exact passes, 9 soft outcomes, 9 wrong reasons, 49 failures across 554 conformance cases |

The CPU-only benchmark reported 62.6 ms median and 107.2 ms p95 for typed text under 1 KB. For 1–4 KB EXTERNAL text it reported 620.6 ms median and 817.0 ms p95. For the four documents over 12 KB the median was 8.92 s. Peak recorded firewall RSS was 1,974 MB. These are component timings, without wallet interactions or model inference. [Numeric summary](../../input_firewall/eval/result_final/results_summary.json), [runtime thresholds](../../input_firewall/input_guardrails/config/thresholds.py), [held-out report](../../input_firewall/eval/result_final/README.md)

## Failure analysis and reproduction

The old seed review counted wordlist hits scattered across legitimate transfers and interrupted 82/122 long requests. Contiguous-word checking reduced that to zero in the compared subset. Escaped line breaks in attachment JSON also caused missed spans. A same-length inspection view makes line-break-aware matching possible while retaining replacement offsets. Strict fail-closed bounds and a high-confidence USER block threshold preserve many benign requests but respectively stop some long receipts and admit a substantial direct-injection fraction. Conformance failures include benign encoded requests blocked, unexpected reason codes and detector misses. Credential fragments outside supported patterns, names that resemble ordinary words and inaccurate OCR remain limitations. The product still needs independent evidence that external text cannot move from data into authorization on the allowed and warned paths. [Cross-component failure analysis](failure_analysis.md)

From `input_firewall/`, follow the pinned setup and run `.venv/bin/python -m unittest discover -s input_guardrails/tests -t .`. The [evaluation runbook](../../input_firewall/eval/RUNBOOK.md) documents `eval/run_all.sh final`, the full model comparison and the exact conformance suite. Full-laptop outbound and log scanning at the final demo revision, including provider and optional debug paths, is `["INFO MISSING"]`.
