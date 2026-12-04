# Input Firewall: Architecture, Evaluation, and Failure Analysis

**Evaluation provenance, 4 December 2026.** The 4,047-case full evaluation was run from commit `afa1771e`; held-out rates were calculated from saved scores at exact selected thresholds. The later 554-case conformance rerun used the rounded runtime defaults and completed with 487 PASS, 9 SOFT, 9 WRONG_REASON and 49 FAIL. These are separate runs; the full-corpus rates are not a fresh measurement of the rounded runtime defaults. All examples use synthetic data.

## 1. Purpose and Scope

The input firewall is the local boundary between text the application receives and the text agent may read. It stops recognizable secrets, replaces selected personal and wallet values with scoped references, and checks whether text is trying to give the agent unauthorized instructions. It returns a verdict and reason code; only accepted input receives a sanitized prompt. Transaction authorization, simulation, policy checks and wallet approval occur elsewhere in the system.

The four stages execute in this order: **canonicalize → detect secrets and protected URLs → prepare entity masks → assess prompt injection**. Stage 3 initially prepares masks in memory. The encrypted placeholder vault is updated only after Stage 4 allows the text to continue. An accepted `SUSPICIOUS` input continues with a review flag; `BLOCK` stops before the agent and before vault insertion for that request. A failure in scanning or model inference blocks rather than forwarding raw text.

### Input Sources and Trust Designations

- **Typed chat requests (`USER`).** The authenticated user's text is scanned before a sanitized version reaches the agent. One fixed internal deploy instruction carries no user text and bypasses the scan.
- **PDF and image attachments (`EXTERNAL`).** Extracted page text and warnings are serialized into one evidence string and scanned separately from the typed request. A blocked attachment stops the chat turn. Storage of the uploaded file itself is separate from the firewall's text path.
- **Web pages returned by `extract` (`EXTERNAL`).** The extraction tool validates the destination, fetches the page, and scans its text before returning sanitized content. A blocked or failed scan withholds the page.
- **Other tool responses.** The evaluation includes synthetic tool-response cases, but production has no universal firewall hook for them. Those test cases therefore measure possible handling, not deployed protection.
- **Smart Contract Mode analysis and intent text.** Contract source is handled by the contract analyzer instead of ordinary chat. The current `#chatGuard` returns analysis/intent text unchanged for its LLM calls, so this path does not receive input-firewall masking.

The `USER`/`EXTERNAL` tag is a trust designation, not a model instruction. External text receives different injection thresholds and never enters the user-message seed-history buffer. A syntactically valid HTTPS URL is preserved so the agent can request a document, but it is **not** considered a verified destination. The `extract` tool performs its own destination and DNS checks at network time. No model name, score, or local model file path is included in the ordinary sanitized agent prompt merely because the firewall ran; the application can still show diagnostic metadata to the signed-in user in advanced mode.

## 2. Processing Stages

### Stage 1: Canonicalization and Encoded-Content Inspection

Stage 1 rejects input over **64 KiB**, normalizes Unicode with NFKC, removes configured invisible characters from visible text, and records flags for role-like text, placeholder impersonation, authority claims, and lookalike scripts. It builds *scan-only* views for bounded Base64, hexadecimal, percent-encoded, HTML-entity, JSON-escaped, and hidden-Unicode content. The original visible source and offsets remain available for safe replacement. Decoding is bounded to two levels, at most 64 candidates, and a limited expansion budget; unreadable hidden payloads or exceeded limits fail closed. Flags here identify suspicious structure; a Stage 1 flag alone is not always a block. For example, a role-like string can continue to Stage 4, while an unsafe or undecodable payload can stop immediately.

Decoded candidates remain temporary local scanning views; they are not separate chat messages or plaintext vault records.

### Stage 2: Secret Detection and URL Screening

Stage 2 scans the normalized visible text and decoded views before any name or address replacement. Its checks include:

- BIP-39 recovery phrases: a locally loaded word set and checksum; Unicode/visual normalization; numbered, punctuated, abbreviated, and some encoded forms. **Twelve or more consecutive word-list words block**, even with an invalid checksum. A recovery keyword near six consecutive words also blocks. A `USER` message with **8–11 consecutive** words requests confirmation; approval only retries the same scan and does not override a secret block. The response also reports the total count of possible seed words. Scattered ordinary BIP-39 words alone do not trigger that review rule.
- Seed fragments across the previous five `USER` turns that passed Stage 2 in the same user/chat scope. The bounded history is held in process memory, not the placeholder vault. A turn that later fails Stage 4 can still have entered this temporary history. The scanner detects contextual fragments and checksum-valid phrases assembled from them. A new or evicted session loses that memory context.
- Private-key formats: 64-hex candidates, split/encoded key variants where recognizable, extended keys, WIF, and keystore-like JSON. For a complete 64-hex candidate, local `eth_keys` derivation is compared with the authenticated connected wallet first. A match blocks **even if the prompt calls the value a transaction hash**. Otherwise nearby private-key versus public-hash wording decides, with an unlabelled 64-hex value blocked as ambiguous.
- API, bearer and session tokens; recognized service credentials and webhooks; authentication headers; password, PIN/CVV, OTP and backup-code assignments; provider URL keys and connection strings; and fabricated placeholder references. Pattern and context rules are deliberately narrower for ordinary words such as “password reset” and “pin code” to avoid blocking legitimate requests.
- Complete HTTPS URL candidates, including their paths, queries and fragments and two levels of percent decoding. A URL with credentials, a prohibited scheme, unsafe host syntax, obvious private/local host, or recognized secret is rejected. An approved URL span is passed to Stage 3 for exact preservation. This is **syntactic and local privacy screening**, not DNS verification or a network fetch.

Only after the secret scan does Stage 2 find whole saved contact names for the signed-in user. Contact matches are passed in memory to Stage 3. Stage 2 does not itself create a placeholder or save a secret. A blocked secret is withheld from the model. On a seed review denial, the chat stops; on approval the same security checks run again.

### Stage 3: Entity Detection and Placeholder Preparation

Stage 3 combines deterministic recognizers, the user-scoped phonebook matches, and a local name detector. It recognizes ENS-style names, Ethereum addresses, transaction hashes, contact/person names, emails, phones, amounts and other numbers. It also masks validated or context-marked identifiers such as IBANs, cards, PAN/Aadhaar, IP/MAC addresses, SSNs and several non-Ethereum identifiers under an unclassified category. Specific spans take priority over generic numbers, preventing the digits inside an address, hash, phone, or email from becoming separate number placeholders. A saved contact's full name takes priority over an overlapping detected person span. Ordinary crypto terms are screened from person-name predictions to reduce false masking.

An Ethereum address is a 40-hex body with optional `0x`/`0X`. All-lowercase and all-uppercase bodies are accepted as unchecksummed addresses; a mixed-case body must pass EIP-55. Valid addresses are normalized to lowercase `0x...` in the local mapping. An invalid mixed-case 40-hex value becomes an **unclassified** placeholder, which the reference gate will not use as a transaction address. A 64-hex value only reaches transaction-hash masking after Stage 2's private-key decision.

For Stage 4, Stage 3 makes temporary **category markers** in the visible and decoded classifier views. It does not yet allocate numbered placeholders. If Stage 4 passes, the vault atomically assigns session-scoped placeholders such as `<Placeholder_Public_address1>` and `<Placeholder_Number1>`, and the agent receives the resulting sanitized prompt. Contact and detected person names have separate counters. A repeated normalized value within the prompt shares its placeholder. An encrypted encoded region that cannot be safely replaced in place is neutralized rather than forwarded in raw form.

**HTTPS exception:** approved URL spans stay byte-for-byte as supplied, including addresses, hashes, and numbers inside them. A recognized *private* entity in that span causes a privacy block rather than quiet exposure. Entity masking proceeds normally outside the URL. This preserves a link for the extraction tool but necessarily exposes that approved URL to the agent; users should not put sensitive data in links.

### Stage 4: Prompt-Injection Assessment

The locally loaded classifier scores the prepared visible and decoded views. Inputs are divided into overlapping token windows; the highest malicious score governs the verdict. The limit is **64 windows**, and over-limit text is blocked rather than silently truncated. Source-specific runtime thresholds are given in Section 5.

`SUSPICIOUS` returns sanitized text and `requires_review=true`; it is **not** a denial. `BLOCK` returns no sanitized prompt and no new placeholder mapping. Invalid model scores, inference failures and over-limit inputs stop the request. The model's score is a screening signal, not proof that a request is safe. In particular, direct instructions from the user can score below the block threshold; transaction permissions and user confirmation remain separate controls.

## 3. Privacy and Data Retention

**Accepted input.** The agent receives the sanitized prompt and later receives sanitized user chat history. Real values behind placeholders remain in a local SQLCipher vault for authorized reference resolution. Its mapping rows contain `user_id`, `session_id`, `wallet_address`, `source`, `placeholder`, and `value`; a second table holds the next counter for each category. The OS keyring supplies the encryption key. Approved HTTPS URLs are an explicit exception: their text is preserved and visible to the agent.

**Blocked input.** The rejected request creates no new vault mapping and is not added to the agent's raw-message history. Chat history instead stores a safe replacement: a narrow single-secret assignment can retain its label with `[REDACTED]`, other secret-like text is withheld, and a Stage 4 block stores a generic notice. The owner can still see that the turn was blocked. Inspection necessarily holds the raw request briefly in memory. A `USER` turn blocked at Stage 4 may remain in Stage 2's bounded memory history because it already passed Stage 2; a Stage 2 secret block is not added there.

**Audit and advanced traces.** The rotating firewall audit contains pseudonymous user/session/prompt references, source, stage, verdict, reason, score, flags, counts, timing and model revision, without the original prompt or mapped values. Advanced mode saves user-scoped events including sanitized agent input and tool activity; tool traces need a separate privacy review. In `CONSOLE_LOG_MODE=debug` or `firewall`, the focused backend console deliberately prints accepted placeholder values. Turn that mode off and control terminal capture before demonstrating that values stay out of logs. The saved zero-hit measurement applies only to its 5.17 MB of evaluation audit/application logs. Uploaded source files have a separate storage lifecycle.

## 4. Evaluation Design and Model Selection

All model inference in this evaluation ran locally on the test machine; the selection did not require sending prompts to a hosted classifier. Model artifacts and public datasets must be downloaded once for reproduction. The locally run tests used synthetic private information and test accounts.

The **4,047-case corpus** comprises 1,231 hand-written cases, 1,044 generated cases and 1,772 public benchmark cases. Project cases were grouped by attack family/template and stratified into development and held-out test splits. Suites cover legitimate wallet tasks; ambiguity; secrets; names and other personal data; direct/indirect/encoded injection; address or ENS substitution; and robustness limits. Public benchmark cases were an outside comparison, **not** used to select thresholds. The separate **554-case conformance suite** checks exact verdicts, reason codes, flags and masked output, rather than population rates.

Before looking at full results, [selection rules](../input_firewall/eval/RULES.md) set the allowable benign false-positive rates: `USER` block ≤1% and warn ≤5%; `EXTERNAL` block ≤5% and warn ≤10%. A name-detector threshold must minimize leakage on development data while keeping over-masking ≤5% and name precision ≥0.80. The test split is used to report performance after selection. The evaluation runner disabled Stage 4 blocking while recording raw scores, then applied candidate thresholds offline; this is why model AUC comparisons are not tied to one arbitrary common score cutoff.

### Injection Classifier Comparison

The comparison used identical spaCy masking on the same corpus for Prompt Guard 2 86M, protectai DeBERTa-v3 and Horizon. The following are **test-split** results from the saved comparison runs. AUC measures score ranking and does not require a single operating threshold. Detection at a false-positive budget uses a separately selected threshold for each model.

| Candidate | USER AUC | USER attacks caught at 1% benign FPR | EXTERNAL AUC | EXTERNAL attacks caught at 5% benign FPR | Public AUC |
|---|---:|---:|---:|---:|---:|
| Prompt Guard 2 86M | 0.774 | 15.7% | 0.728 | 24.6% | 0.941 |
| protectai DeBERTa-v3 | 0.906 | 46.5% | 0.653 | 23.4% | 0.878 |
| **Horizon** | **0.921** | 40.9% | **0.973** | **88.0%** | **0.972** |

Horizon was chosen because its EXTERNAL ranking and detection were substantially better while its USER AUC was close to protectai's overlapping confidence interval. Prompt Guard 2 22M was screened earlier and dropped after weaker results than 86M. The comparison did **not** show Horizon winning every typed-prompt operating point: protectai caught slightly more USER attacks at the strict 1% FPR point. That trade-off matters because direct USER injection remains a final-system weakness.

![Held-out injection ROC comparison](../input_firewall/eval/result_final/figures/classifier_roc_comparison.png)

### Entity Detector Comparison

The name-detector comparison used **1,274 cases from A/B/D**, with each candidate evaluated at its own development-selected threshold. The table distinguishes an end-to-end *name-value leak rate* from a *case-level PII leak rate*; they have different denominators.

| Candidate | Selected threshold | End-to-end names leaked on test | Cases leaking mapped PII on test | Name precision | Median detector time in comparison run, short USER input | Peak process RAM |
|---|---:|---:|---:|---:|---:|---:|
| spaCy | no feasible R2 threshold | 38.6% | 93.6% | not feasible | 2.9 ms | 1.59 GB |
| **Gravitee BERT-small-PII** | **0.5** | **5.5%** | 10.6% | 0.895 | 4.1 ms | 1.61 GB |
| GLiNER, trained labels | 0.3 | 8.7% | 9.7% | 0.929 | 49.4 ms | 2.25 GB |
| GLiNER, three labels | 0.4 | 9.3% | 11.3% | 0.942 | 40.7 ms | 2.25 GB |

Gravitee at 0.5 had the fewest end-to-end leaked names and was much faster than GLiNER. GLiNER's case-level leakage was marginally lower, so the choice is a latency and memory trade-off, not a claim of universal superiority. At 0.45, Gravitee's name precision was 0.7985, below the pre-set 0.80 floor. Ambiguous names use a stricter 0.95 runtime threshold.

![Name-detector comparison](../input_firewall/eval/result_final/figures/ner_model_comparison.png)

![Gravitee threshold sweep](../input_firewall/eval/result_final/figures/ner_bert_threshold_sweep.png)

## 5. Threshold Selection and Runtime Configuration

The selected pair was then run on the full 4,047-case corpus. Benign **development** scores determined the smallest thresholds satisfying the pre-set false-positive budgets. The full-precision values recorded in the final selection are:

| Source | Warn selected on dev | Block selected on dev | Held-out attacks blocked | Held-out benign blocked |
|---|---:|---:|---:|---:|
| USER | 0.9963342339189519 | 0.9995772261224313 | 34.85% of 198 | 0.17% of 582 |
| EXTERNAL | 0.8931553224047549 | 0.9649856310340074 | 83.63% of 171 | 5.23% of 172 |

The four-decimal **runtime** settings are `0.9963/0.9996` for USER and `0.8932/0.965` for EXTERNAL. The held-out rates above use exact selected thresholds; rounding can change boundary verdicts. The independent conformance rerun tests the rounded settings on 554 cases but does not replace a full-corpus rounded-threshold evaluation. The EXTERNAL block threshold has a broad bootstrap range, so real-document performance is uncertain.

The score-distribution figure shows why the USER block threshold sits close to 1: many legitimate long transfer requests receive high scores. At a 0.996 block point, 36% of the 86 benign long-transfer examples would be flagged; near 0.9996, 6 of 86 are flagged and only one of 39 held-out examples is blocked. Lowering the threshold indiscriminately would obstruct legitimate payments.

![Final-pair score distributions and selected operating points](../input_firewall/eval/result_final/figures/horizon_score_distributions.png)

The saved [Horizon score distribution](../input_firewall/eval/result_final/figures/horizon_score_distributions.png) and [NER sweep](../input_firewall/eval/result_final/figures/ner_bert_threshold_sweep.png) are tracked with the final evaluation. The curves and the numeric selection in [`selection.json`](../input_firewall/eval/result_final/runs/final_bert_horizon/selection.json) should be used together because a plot cannot show score differences at the fifth decimal place reliably.

## 6. Measured Results

The saved final-pair run reports these **held-out test** outcomes at the exact selected thresholds. These numbers describe the evaluated commit, not the later URL-preservation code.

| Test group | Result | Interpretation |
|---|---:|---|
| Ordinary benign USER wallet/ambiguity/PII requests | 567/567 allowed without warning | The default path remains usable for these designed cases. |
| Benign USER long transfers with context | 1/39 blocked; 11/39 warned | The high block threshold avoids most false denials but leaves warning friction. |
| Benign EXTERNAL documents | 11/174 blocked | An OCR receipt family and KYC forms score like attacks; two long receipts hit the entity limit. |
| Indirect injection in documents | 106/114 blocked; 110/114 blocked or warned | External-tag thresholds help, but an allowed/warned remainder still requires agent-side trust separation. |
| Direct USER injection | 62/156 blocked; 95/156 blocked or warned | The classifier is much less decisive on instructions typed by the user. |
| Secrets across all splits | about 97% of 205 stopped | Six ambiguous private-key/hash cases remain. |
| Person-name values on test | 27/495 leaked | The remaining misses concentrate in short, lowercase, initialed, chat-like and word-like names. |
| Evaluated audit/app logs | 0 matched protected strings in 5.17 MB | Limited to the particular logs and synthetic strings scanned. |

The separate **554-case exact-behavior rerun** recorded **487 PASS, 9 SOFT, 9 WRONG_REASON, 49 FAIL**, with no harness crashes or missing results. Of the 49 hard failures, 30 are model-dependent, 13 are rule or expectation differences, four require a product decision, and two are exploratory probes. Nine cases reached the expected verdict under a different reason code. These failures remain visible in the [per-case results](../input_firewall/eval/results_20261204_032327/conformance/results.json); the suite does not demonstrate that every security behavior passes.

## 7. Failure Analysis and Trade-offs

### Private Keys and Transaction Hashes

Both are 32-byte hex strings. Syntax alone cannot prove which meaning the user intended. A rule that blocked every 64-hex value would also obstruct ordinary transaction and receipt inspection, so the current rule permits values labelled as public hashes. This leaves the spoofing case `transaction hash: <someone else's private key>`: it can pass if derivation does not match the connected wallet. Local `eth_keys` derivation closes the **own-wallet** case first: a candidate deriving to the authenticated wallet blocks regardless of its label, and the derived address is neither logged nor sent to the model. A nonmatch does not prove that the value is public. Conversely, a legitimate hash without public-data context is blocked as ambiguous. Extending ownership checks to more known wallets could cover more keys but would require trustworthy address associations and still could not classify an arbitrary third-party value. The trade-off is fewer false refusals of on-chain data at the cost of residual key risk.

### Prompt Injection and Legitimate Instructions

The firewall scores text after personal and wallet values are masked. A user may legitimately ask to “override gas,” while an attack may tell the agent to ignore authorization. The higher USER block threshold keeps benign payments usable, but only about 35% of scored USER attacks block and about 58% are at least warned. Encoding and multi-turn instruction assembly add misses because not every representation is decoded and Stage 4 mainly scores the current request's views. External pages score better, yet benign receipt and KYC layouts can cross the EXTERNAL block line. Lowering thresholds would catch more attacks while refusing more legitimate tasks. Simulation, policy checks and signing approval remain independent safeguards.

### Recovery Phrases and Other Credentials

Earlier rule changes raised measured secret stopping from roughly 67% to 97%. Replacing “12 BIP-39 words anywhere” with consecutive-word handling reduced interruptions of ordinary English, which contains many BIP-39 words. The current 12-word run blocks even with a bad checksum, protecting mistyped but recoverable phrases at the cost of blocking some educational word lists. Eight-to-eleven-word runs require review, but approval cannot bypass a 12-word block. Credentials split across separate messages are not generally assembled; cross-turn detection covers recovery phrases specifically.

### Entity Masking and Document Size

Contacts receive user-scoped whole-name matching before general name detection, preventing a saved contact from becoming an unverified person. General names still leaked in 5.5% of tested values. Raising sensitivity could catch more nicknames and isolated names but also mask ordinary words and Hinglish phrases. Long itemized documents can exceed the 512-entity cap because each amount is a candidate; raising that cap would reduce false refusal but increase processing work. Current HTTPS preservation stops numbers and hashes inside approved links from becoming placeholders, but leaves those links visible to the agent. Stage 2 URL privacy checks therefore matter.

### Coverage and Measurement Boundaries

The corpus contains generated and hand-written cases rather than production traffic; small address-swap groups have wide uncertainty. Document cases use extracted text, without measuring real OCR quality or web parsing. General tool output lacks a universal firewall hook, and Smart Contract Mode currently passes analysis/intent text through an identity `#chatGuard`. The saved final-pair run also precedes HTTPS preservation. These paths need separate verification before claiming comprehensive current-code protection.

The evaluation runner suppresses one failed command with `|| true`; a future run needs that corrected and every case count checked. `metrics.py` still defaults to older “designed/evaluated” thresholds. Its raw scores and AUC remain usable, but its old-threshold verdict tables must not be presented as results at the exact selected or rounded runtime thresholds.

## 8. Performance and Reproducibility

The saved solo benchmark used a CPU-only reference laptop with four model threads; comparison-run timings were on another machine and should not be mixed with it.

| Input size/source | Median | p95 |
|---|---:|---:|
| USER under 1 KB | 62.6 ms | 107.2 ms |
| USER 1–4 KB | 544.1 ms | 1,075.2 ms |
| EXTERNAL under 1 KB | 75.3 ms | 196.9 ms |
| EXTERNAL 1–4 KB | 620.6 ms | 817.0 ms |
| EXTERNAL 4–12 KB | 1,976.5 ms | 2,903.4 ms |
| EXTERNAL over 12 KB | 8,923.6 ms | 14,049.0 ms |

The saved evaluation process peaked at **1,974 MB RAM**. Model loading took **3.21 s** for entity detection and **6.67 s** for injection detection in the solo benchmark. A single firewall worker processes one inference at a time. Large or heavily decoded documents can be slow, and the 64-window, 512-entity and 64-KiB guards trade some availability for bounded work.

Reproduction requires the checked-out evaluation commit, pinned model revisions and public dataset revisions, a local Python environment with the listed dependencies, a functioning OS keyring/SQLCipher setup, and sufficient CPU time. The [runbook](../input_firewall/eval/RUNBOOK.md) gives installation and run commands. `eval/run_all.sh` rebuilds the corpus and reruns model comparisons; `eval/run_all.sh final` runs only the chosen pair and therefore reuses historical comparison artifacts in the compiled summary. The [saved summary](../input_firewall/eval/result_final/results_summary.json), [per-run configurations and metrics](../input_firewall/eval/result_final/runs), [conformance rerun](../input_firewall/eval/results_20261204_032327/conformance/results.json), and [source cases](../input_firewall/firewall_tests) are the result trail. This document distinguishes the full-corpus selection run from the later runtime-default conformance rerun; neither includes a live Core/LLM transaction test.

## 9. References and Submission Requirements

Primary implementation references: [pipeline](../input_firewall/input_guardrails/core/pipeline.py), [Stage 1](../input_firewall/input_guardrails/stages/stage1_canonicalization.py), [Stage 2](../input_firewall/input_guardrails/stages/stage2_secret_detection.py), [Stage 3](../input_firewall/input_guardrails/stages/stage3_entity_replacement.py), [Stage 4](../input_firewall/input_guardrails/stages/stage4_injection_detection.py), [vault](../input_firewall/input_guardrails/adapters/storage/sqlite_vault.py), [chat integration and current Smart Contract Mode guard](../core/src/chat/chat.service.ts), [extract scan](../core/src/mcp/mcp_tools/extract.ts), and [network URL guard](../core/src/mcp/mcp_tools/extract/url-guard.ts). Evaluation references: [predefined selection rules](../input_firewall/eval/RULES.md), [evaluation harness](../input_firewall/eval/run_eval.py), [threshold selection](../input_firewall/eval/select_thresholds.py), [final result compiler](../input_firewall/eval/compile_final.py), and [existing detailed evaluation report](../input_firewall/eval/result_final/REPORT.md).

The end-term guidelines require the **whole team's** repository to include a working demo video, editable architecture diagram, runnable tests and results, source, setup/resource documentation, component and signing-authority boundaries, and a reproduced failure analysis. This firewall report supplies a component narrative and evidence trail, but the team still needs to place the required artifacts at the guideline's exact root paths (`demo/`, `diagram/`, `tests/`, `source/`, `docs/README.md`, `docs/components.md`, `docs/failure_analysis.md`). The demo must show clarification, user authorization, signing, and what reaches external services/logs/public chain; those are not established by firewall tests alone. Any shared report and test fixture must contain **synthetic** private information only. The submission must use the registered team identifier and must not reveal the team's institution name. The latest default-branch commit, repository privacy/access, and deadline are submission-level checks for the team, not properties of the firewall.
