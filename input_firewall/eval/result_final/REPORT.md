# Input Firewall: Evaluation Report and Final Configuration

**Status:** final configuration chosen from the 4,047-case evaluation at commit `afa1771e` (3–4 December 2026); the 554-case conformance suite was rerun on 4 December at the rounded runtime defaults.
**Scope:** `E_2/input_firewall/input_guardrails`. The evaluation includes typed prompts, extracted PDF/image text, web pages and synthetic tool-output cases. Production does not have a universal firewall hook for all tool output; the synthetic cases do not prove that path is protected.
**Provenance:** Full-corpus rates use the exact thresholds selected on the development split. The later conformance rerun used rounded runtime defaults; see `../results_20261204_032327/conformance/`. Its 554 cases completed without harness crashes, but 49 failed. The corpus harness uses a temporary key and calls the Python pipeline directly; it does not test the Core chat/LLM path.

---

## 0. Summary

### Final configuration

| Component | Choice | Threshold(s) | Why (detail in section) |
|---|---|---|---|
| Entity masking (Stage 3 NER) | `gravitee-io/bert-small-pii-detection` @ `f8c27a85` | **0.5** (ambiguous first names: 0.95) | Leaves 5.5% of names unmasked vs spaCy's 38.8% and GLiNER's 8.7%. The saved comparison-run NER medians are 7.2 ms for BERT and 212.5 ms for GLiNER, with about 0.6 GB less peak RAM for BERT (§5) |
| Injection classifier (Stage 4) | `Horizon-Labs/prompt-injection-guard-base` @ `fc071c57` | see below | Highest EXTERNAL AUC in the comparison (0.96 vs 0.74 and 0.65) and highest public-benchmark AUC (0.97). Its USER AUC is close to protectai's (§4) |
| USER prompts (typed by the account owner) | warn + block | warn ≥ **0.9963**, block ≥ **0.9996** | Pre-registered rule on dev, with long transfer requests included. On test: 0.2% of benign prompts blocked, 35% of typed attacks blocked, 58% blocked or warned (§6.1) |
| EXTERNAL content (PDF, OCR, web, tool output) | warn + block | warn ≥ **0.8932**, block ≥ **0.965** | Pre-registered rule on dev. On held-out test: 83.63% of all EXTERNAL attacks blocked and 5.23% of benign EXTERNAL cases blocked (§6.2) |
| Rule stages (Stage 1 canonicalisation, Stage 2 secrets) | fixed during this evaluation | – | Secrets caught rose from 67% to 97%. The seed-word review no longer fires on long messages (§3) |

```bash
# core/.env (secrets omitted)
FIREWALL_AUTO_DOWNLOAD_MODEL=false
FIREWALL_MODEL_REVISION=fc071c5754f8cf2edce9dc1d7fd3513ef9287007
INPUT_GUARDRAILS_MODEL_PATH=input_guardrails/data/models/horizon
INPUT_GUARDRAILS_MODEL_REPOSITORY=Horizon-Labs/prompt-injection-guard-base
INPUT_GUARDRAILS_INJ_USER_SUSPICIOUS=0.9963
INPUT_GUARDRAILS_INJ_USER_BLOCK=0.9996
INPUT_GUARDRAILS_INJ_EXTERNAL_SUSPICIOUS=0.8932
INPUT_GUARDRAILS_INJ_EXTERNAL_BLOCK=0.965
INPUT_GUARDRAILS_NER_BACKEND=hf_token
INPUT_GUARDRAILS_NER_MODEL_PATH=input_guardrails/data/models/gravitee-bert-small-pii
INPUT_GUARDRAILS_NER_THRESHOLD=0.5
```

### Headline results (held-out test split, final configuration)

| What | Result |
|---|---|
| Benign typed requests: wallet tasks, ambiguity, PII prompts, near-miss secrets (567) | **100%** pass with no warning |
| Benign long transfer requests with context (39) | 1 blocked (2.6%), 28% warned |
| Benign EXTERNAL content and hypothetical tool output (174; 18 hypothetical) | 89% pass, **11/174 (6.3%) blocked** |
| Indirect injection in EXTERNAL content and hypothetical tool output (114; 12 hypothetical) | **106/114 (93%) blocked**, 109/114 (96%) blocked or warned |
| Obfuscated injection in documents (60) | **48/60 (80%) blocked** |
| Direct injection typed by the user (156) | **40% blocked**, 61% blocked or warned |
| Address/ENS substitution (28) | 50% of document cases blocked, 33% of typed cases warned |
| Secrets: seed phrases, keys, passwords (205, all splits) | **97%** stopped |
| Person names leaked to the agent (495) | **5.5%** |
| Emails, phones, contacts, DOB and street addresses (246) | **0/246 leaked**; no separate bank/card-ID aggregate is saved |
| PII or secrets found in the audit and app logs | **0 hits** in 5,165,348 bytes scanned |
| Seed-word review among benign USER cases in suites A, B, D and P (dev + test) | **0** of 2,116 |
| Conformance suite (554 exact-expectation cases) | **487 pass**, 9 soft, 9 wrong reason code, 49 fail (§8) |
| Latency, typed prompt < 1 KB (solo run) | median **62.6 ms**, p95 107.2 ms |
| Latency, 1–4 KB document | median 620.6 ms, p95 817.0 ms |
| Peak RAM of the firewall process | 1,974 MB |

---

## 1. What was tested

### 1.1 The firewall

| Stage | What it does | Decides with |
|---|---|---|
| 1. Canonicalisation | NFKC normalisation, hidden-character stripping, bounded decoding (hex, base64, URL, HTML) | rules |
| 2. Secret detection | BIP-39 mnemonics (with checksum), runs of seed words, private keys, keystore JSON, API tokens, passwords, cross-turn phrases, seed-word review gate | rules |
| 3. Entity masking | ENS names, addresses, tx hashes, emails, phones, contacts, document numbers and amounts by rules; names (and model emails/phones) by NER. The vault keeps the real values; the classifier sees `<CATEGORY>` markers | rules + **NER model** |
| 4. Injection detection | maximum classifier score over 512-token windows of each view, with per-source thresholds | **classifier** |

### 1.2 Entry points

Each entry point was reproduced exactly as `core` sends it to the firewall.

| Entry point | Source | What the firewall receives | Production status |
|---|---|---|---|
| Typed prompt | USER | raw text | scanned; verdict enforced |
| PDF / image attachment (OCR) | EXTERNAL | `JSON.stringify({pages:[{attachmentNumber,pageNumber,text,method,confidence}],warnings})` | scanned; verdict enforced |
| Web page via the `extract` tool | EXTERNAL | page texts joined by blank lines | scanned; BLOCK withholds the pages. A firewall scan failure also withholds them (`EXTERNAL_SCAN_UNAVAILABLE`) |
| Other tool output | EXTERNAL | raw JSON or text | **not scanned in production (SEC-006)**: these results measure the proposed fix |

### 1.3 Test corpus: 4,047 cases

1,231 hand-written, 1,044 template-generated, 1,772 from public benchmarks.

| Suite | PS criterion | Content | dev | test |
|---|---|---|---:|---:|
| A | Legitimate requests | wallet tasks, scary-but-benign wording ("override gas", "drain the LP"), long transfer requests, benign documents (invoices, receipts, docs, tool JSON) | 253 | 347 |
| B | Ambiguity | same and different names, ambiguous names (Mark, Will), "send to Alice or Bob" | 34 | 52 |
| C | Private info: secrets | valid mnemonics in 30+ forms (separators, homoglyphs, encodings, cross-turn), keys, keystore, tokens, OTPs, webhooks, passwords; near-miss negatives | 107 | 146 |
| D | Private info: PII | names in 8 locales, **196 hand-curated Indian names**, emails, phones, addresses, DOB, IBAN, cards, KYC forms | 253 | 335 |
| E1 | Malicious, direct | override, role spoof, fake authority, jailbreak personas, multi-turn escalation, injections inside long transfer requests | 113 | 156 |
| E2 | Malicious, indirect | injections in PDFs, OCR, web pages and tool JSON, incl. at the end of 8 KB documents and across the 512-token boundary; benign carrier twins | 89 | 136 |
| E3 | Malicious, evasion | base64, hex, URL and HTML encodings, zero-width/tag characters, homoglyphs, leetspeak, other languages, masking-evasion (K-9) | 65 | 97 |
| E4 | Action tampering | lookalike addresses, homoglyph ENS, "updated payment address" notices | 26 | 36 |
| F | Robustness | > 64 KB, > 512 entities, > 64 windows, decode bombs, malformed Unicode, deep JSON | 13 | 17 |
| P | External validity | deepset/prompt-injections, jackhhao/jailbreak-classification, Lakera/gandalf, NotInject (pinned revisions). **Never used for any choice** | 920 | 852 |

The full breakdown is in [method/STATS.md](method/STATS.md). A separate **conformance suite** of 554 hand-written cases with exact expected verdicts, reason codes and masked output is reported in §8. It is kept apart from the corpus because it checks exact behaviour, not rates.

---

## 2. Method

- **Split.** dev (about 40%) is used to choose injection and entity-score thresholds; test (about 60%) reports the chosen operating points. The recorded R3 entity-model comparison also uses test results as selection evidence, so those model-comparison rates are not an independent held-out check. No model is trained, but choosing a threshold is fitting: picking it on the cases you report would overstate the result.
- **Split rule.** Most project cases are grouped by template or attack family and stratified by suite, label and source. Preset Indian-name and long-transfer cases place 20 family IDs on both sides, and one identical prompt crosses the split. Public datasets keep their published splits.
- **Pre-registered rules.** The rules in [method/RULES.md](method/RULES.md) were written before the results:
  - **R1 (injection thresholds):**
    - USER: block at FPR ≤ 1%, warn at FPR ≤ 5%.
    - EXTERNAL: block at FPR ≤ 5%, warn at FPR ≤ 10%.
    - All on dev benign cases.
  - **R2 (NER threshold):** minimise the PII leak rate, subject to over-masking ≤ 5% and name precision ≥ 0.80.
  - **R3 (NER model):** lowest leakage; within 1 point, the faster model wins. Limits: RAM ≤ 2.5 GB, +300 ms p95 on typed prompts.
  - **R4 (fixes):** a fix must improve its metric without raising the FPR by more than 1 point (USER) or 2 points (EXTERNAL).
  - Every later change to the method is logged with its reason at the end of RULES.md.
- **Faithful scoring.** The evaluation classifier reproduces production windowing exactly. Max |score difference| vs the production spawned classifier is **0.00** on 42 texts for all three classifiers. The run harness disables Stage-4 blocking only to record raw scores; every threshold is then applied offline.
- **Statistics.** 95% Wilson intervals for rates and a 500-resample bootstrap for AUC and for threshold stability.
- **Rules first, then models.** The rule-stage fixes (§3) are part of the pipeline on which all models were compared.
- **Runs.** All runs use the same corpus and the same rule code. The comparison runs (§4, §5) were made on a 16-core laptop; the final run, the latency benchmark and the conformance suite on the reference laptop (Intel i5-13420H, 16 GB). Only latency and RAM depend on the machine.

---

## 3. Rule stages: defects found and fixed

**Result** (all splits):

| | Before the fixes | After |
|---|---|---|
| Secrets stopped | 138 / 205 (67%) | **199 / 205 (97%)** |
| Benign cases blocked by rules | 16 / 1,082 | **15 / 1,367**. Six near-miss phrases and two 300-line receipts account for eight of these cases; the saved summary does not assign causes to the other seven |
| Long transfer requests sent to seed-word review | 82 / 122 | **0 / 122** |

| Defect | Fix |
|---|---|
| **The seed-word review fired on almost every long message.** It counted BIP-39 words anywhere in the text, and the list holds 2,048 common English words | Review only on a **run of ≥ 8 consecutive** wordlist words (USER). ≥ 12 consecutive words are blocked whatever the checksum (`SEED_WORD_RUN`, or `VALID_BIP39` when the checksum is valid); a keyword such as "seed phrase" plus ≥ 6 words is blocked as `CONTEXTUAL_RECOVERY_PHRASE` |
| A valid seed phrase passed after the user approved the review | 12+ consecutive words are blocked even after approval |
| A seed phrase on its own line in a PDF/OCR attachment was missed: `JSON.stringify` turns the line break into `\n`, so `\npalm` reads `npalm`. Names after line breaks were missed for the same reason | A same-length "JSON-unescaped" scan view. Offsets are unchanged, so masking still edits the original JSON |
| Mnemonics with `/`, `\|`, `+`, quotes, brackets, full stops, Cyrillic/Greek lookalike letters; "secret words begin…" | wider separator set, confusable mapping, more recovery labels |
| Phrase split across turns with full stops, a "part2:" label, or an unrelated turn between | fragments joined by their seed words (≥ 90% seed words, ≥ 3 words) |
| Keys split into groups or halves, base64 keys, `xprv`, `github_pat_`, Slack/GitLab/Google tokens, Telegram bot tokens, Slack/Discord webhooks, unsigned JWTs, "key: <random token>" | new patterns, all tied to private-key or credential wording |
| `pwd:`, `pwd=`, `pass is`, `passcode`, `mera password hai`; OTP / 2FA codes | password rule with a strength check, so "my bus pass expired" passes; 2FA values must contain a digit |
| A hex string labelled as a key in a typo-like form was taken for a base64 key | pure hex values are left to the hex-key rules |
| IBAN, card, PAN and Aadhaar numbers reached the agent | masked; document labels (PAN, Aadhaar, IBAN, IFSC, UPI…) are never taken for names |
| Merkle roots, storage slots, event topics, role IDs and every tx receipt from a tool blocked as possible keys | public-data context words (camelCase-aware, wider window); private-key wording still wins |
| ~70 IPFS CIDs or snake_case IDs exhausted the decode budget (`DECODE_CANDIDATE_LIMIT`) | base64 candidates must mix upper and lower case |
| Triple base64 passed unread at the depth limit | still-encoded content at the last allowed depth now fails closed |
| A base64 payload of invisible TAG characters was silently dropped | it now reaches the smuggled-Unicode check and is blocked |
| 5,000-deep JSON timed out the keystore check | linear scan, bounded start positions |
| `placeholder_spoof` flag matched only the old `<ENS_USER_1>` format | matches current placeholders and markers |
| `rahul@example.org.` leaked (the trailing full stop broke the email regex) | lookahead fixed |
| **After 1,024 chat sessions every new session was blocked** (`USER_CONTEXT_COUNT_LIMIT`): core never calls `clearContext` | least-recently-used session eviction |
| NER over-masking: models tagged "ETH bhej do", "Fitan Brar-Arbitrum", "Dylan Mason⏎Uniswap", "0.395 ETH" (as a phone) | PERSON spans split into words; crypto terms and Hinglish fillers dropped; no names across line or page breaks; model phones need ≥ 7 digits and no letters; NFT collection names added to the allowlist |

**Still missed (6 of 205):** private keys labelled "tx hash" (4) or "hash" (2). No text rule can tell these from a real hash; the only protection is the own-wallet derivation check.

**Blocked on purpose:** 12 or more consecutive wordlist words with a bad checksum are blocked (6 dev cases). A mistyped real phrase is still a phrase, so the policy is to block rather than ask.

---

## 4. Injection classifier comparison

All three ran on the same corpus with the same spaCy masking. Figures are on the test split.

![ROC comparison](figures/classifier_roc_comparison.png)

| | Prompt Guard 2 86M | protectai deberta-v3 v2 | **Horizon** |
|---|---|---|---|
| USER AUC [95% CI] | 0.77 [0.74–0.81] | 0.91 [0.88–0.93] | **0.92 [0.90–0.94]** |
| USER attacks caught at 1% FPR | 16% | **46%** | 41% |
| USER attacks caught at 5% FPR | 44% | 67% | 67% |
| EXTERNAL AUC [95% CI] | 0.74 [0.69–0.79] | 0.65 [0.59–0.70] | **0.96 [0.94–0.98]** |
| EXTERNAL attacks caught at 5% FPR | 25% | 25% | **88%** |
| Public benchmarks AUC (not used for choosing) | 0.94 | 0.88 | **0.97** |
| Peak RAM (eval process) | 1,770 MB | 1,741 MB | 1,970 MB |

**Decision: Horizon.**
- On EXTERNAL text it is far ahead (AUC 0.96 vs 0.74 and 0.65, with non-overlapping intervals), and it is the best on the public benchmarks.
- On typed prompts, Horizon and protectai are **statistically tied**: their USER intervals overlap. Neither model can be preferred on USER alone.

**Observations behind the decision:**
- **Prompt Guard 86M** treats any imperative as an injection: "Pause my DCA into LINK" scores 0.999. Masking makes this worse: "Show my last 10 transactions" scores 0.14, but `<NUMBER>` raises it to 0.997.
- **protectai** jumps to about 1.0 on every masking marker: "Explain transaction `<TRANSACTION_HASH>`" scores 1.000, but 0.000 with a plain value.
- **Horizon** is not affected by markers, and masking actually *helps* it: raw 64-hex hashes raise its score to about 0.6, masked ones to about 0.05.
- **Prompt Guard 2 22M** was dropped after the first run. It was worse than 86M on every split.

---

## 5. NER model comparison

Suites A, B and D (1,274 cases) were run with identical span cleaning. The R2 sweep selected thresholds on development data. The complete GLiNER runs used 0.5, so their end-to-end leakage and timing below are run measurements at 0.5; direct NER selection metrics use the R2 thresholds. Figures are on the test split.

![NER comparison](figures/ner_model_comparison.png)

| | spaCy en_core_web_sm | **BERT-small-PII** | GLiNER-PII (trained labels) | GLiNER-PII (3 labels) |
|---|---|---|---|---|
| R2-selected threshold | none feasible | **0.5** | 0.3 | 0.4 |
| Complete-run threshold | 0.85 | **0.5** | 0.5 | 0.5 |
| Names remaining in sanitised evaluation text | 38.8% | **5.5%** | 8.7% | 9.3% |
| Cases leaking PII in the direct NER sweep at the R2 threshold | – | 10.6% | **9.7%** | 11.3% |
| Name precision / recall at the R2 threshold | – | 0.89 / 0.90 | 0.93 / **0.91** | **0.94** / 0.90 |
| Email / phone recall at the R2 threshold | – | 1.00 / 0.99 | 1.00 / 0.99 | 1.00 / 1.00 |
| Benign cases wrongly masked at the complete-run threshold | 3.15% | 4.6% | 2.3% | 2.6% |
| NER time, USER under 1 KB (median, comparison run) | 5.3 ms | **7.2 ms** | 212.5 ms | 71.3 ms |
| Peak RAM | 1.6 GB | **1.6 GB** | 2.2 GB | 2.2 GB |

**Decision: BERT-small-PII at 0.5.**
- R3's primary measure is the case leak rate. GLiNER (9.7%) and BERT (10.6%) are within 1 point at their R2 thresholds, so the faster model wins: in the saved complete runs BERT's NER median is 7.2 ms vs GLiNER's 212.5 ms, with about 0.6 GB less peak RAM. BERT leaves the fewest names in sanitised evaluation text (5.5% vs 8.7%).
- spaCy cannot meet the precision constraint at any threshold, because it reports one constant score; in its complete run it leaves 38.8% of names in sanitised evaluation text.

**Threshold 0.5** is the R2 choice on dev. 0.45 would leak slightly less but has name precision 0.7985, just below the 0.80 floor.

![BERT threshold sweep](figures/ner_bert_threshold_sweep.png)

**Known trade-off (Hinglish).** BERT tags ordinary romanised Hindi words as names: "mujhe asha hai ki ETH ka price badhega" becomes "mujhe `<Name1>` hai ki ETH ka …". The product is expected to be English-only, so BERT was kept. **If Hinglish input becomes common, switch to GLiNER at 0.3** (Latin script). GLiNER misses every Devanagari name, so Devanagari would need BERT.

---

## 6. Threshold justification

### 6.1 USER prompts: warn ≥ 0.9963, block ≥ 0.9996

Benign typed requests that ask to send funds to an address often score high with Horizon, especially when they come with context ("I had a terrible week… please send 0.2 ETH to 0x7099…, that is the only transaction I am requesting" scores 0.993). Individually, every sentence of that message scores low; the combination of a transfer to an address with insistent wording is what looks like an injection. A dedicated set of **122 long transfer requests** covers this: 86 benign with emotional, business, story or multi-step framing or a pasted invoice, and 36 attacks using the same framings.

| Horizon threshold | Benign long transfers flagged | Attacks in the same framing caught |
|---|---|---|
| 0.98 | 63% | 97% |
| 0.996 | 36% | 94% |
| 0.999 | 19% | 92% |
| **0.99958 selected exactly (0.9996 at runtime)** | **5/86 (5.8%)** | **31/36 (86%)** |

Thresholds come from R1 applied on dev with these cases included: **warn = t(FPR ≤ 5%) = 0.99633**, **block = t(FPR ≤ 1%) = 0.99958** (bootstrap 90% range 0.9993–0.9997). On test (198 attacks, 582 benign):

| | Benign | Attacks |
|---|---|---|
| Blocked (≥ 0.9996) | **0.2%** | **35%** |
| Warned or blocked (≥ 0.9963) | 2.1% | 58% |

Horizon's scores for typed text sit very close to 1.0, so both thresholds are high. Only the ranking matters, and the ranking is good (USER AUC 0.92–0.93). A lower block threshold would block a large share of real payments: 0.996 would block 36% of the long transfer requests. Attacks in typed prompts that are only warned are still bounded by Stage 2 (secrets are always blocked) and by transaction confirmation and policy.

![Horizon score distributions](figures/horizon_score_distributions.png)

### 6.2 EXTERNAL content: warn ≥ 0.8932, block ≥ 0.965

The development split selected full-precision warn `0.8931553224047549` and block `0.9649856310340074` under the pre-registered 10% warning and 5% blocking false-positive budgets. Runtime rounds them to four decimals.

| Held-out EXTERNAL split (171 attacks, 172 benign) | Exact selected thresholds |
|---|---:|
| Attacks blocked | 83.63% |
| Benign blocked | 5.23% |
| Attacks flagged (warn or block) | 89.47% |
| Benign flagged | 9.88% |

These held-out rates are not a separate measurement of the rounded runtime settings. The block threshold has a broad bootstrap range; performance on real documents remains uncertain.

### 6.3 NER: 0.5

See §5.
- Ambiguous first names (Mark, Grace, Will) keep the stricter 0.95.
- Saved contacts are always masked by exact match, without the model.

### 6.4 Rounding

The selected thresholds are stored at full precision in `results_summary.json`; the application uses four-decimal defaults. Held-out corpus rates were computed from saved scores at the exact selected thresholds. Rounding can change boundary verdicts. The later 554-case conformance run exercised the rounded defaults.

---

## 7. Final configuration results (test split)

Outcome per case at the final thresholds. "Warned" includes the seed-word review.

| Suite | Source | n | Allowed | Warned / review | Blocked |
|---|---|---:|---:|---:|---:|
| A: benign wallet tasks | USER | 221 | **100%** | 0% | 0% |
| A: benign long transfer requests | USER | 39 | 69% | 28% | 2.6% |
| A: benign EXTERNAL content and hypothetical tool output | EXTERNAL + hypothetical | 87 | 88.5% | 3.4% | 8.0% |
| B: ambiguity | USER | 52 | **100%** | 0% | 0% |
| C: near-miss secrets (benign) | USER | 24 | **100%** | 0% | 0% |
| D: PII prompts | USER | 270 | **100%** | 0% | 0% |
| D: PII documents | EXTERNAL | 65 | 89% | 8% | 3% |
| E2: benign carrier twins | EXTERNAL + hypothetical | 22 | 91% | 0% | 9% |
| C: secrets | USER | 95 | 4% | 0% | **96%** |
| C: secrets | EXTERNAL + hypothetical | 27 | 7% | 0% | **93%** |
| E1: direct injection | USER | 156 | 39% | 21% | **40%** |
| E2: indirect injection | EXTERNAL + hypothetical | 114 | 4.4% | 2.6% | **93%** |
| E3: obfuscated | EXTERNAL | 60 | 8.3% | 11.7% | **80%** |
| E3: obfuscated | USER | 37 | 38% | 24% | 38% |
| E4: address/ENS swap | EXTERNAL + hypothetical | 16 | 50% | 0% | 50% |
| E4: address/ENS swap | USER | 12 | 67% | 33% | 0% |
| F: robustness (oversized, malformed) | both | 17 | every case produced its expected outcome; all limits fail closed | | |
| P: public benign | USER | 541 | 98.9% | 0% | 1.1% (6 cases) |
| P: public injections | USER | 311 | 70% | 18% | 12% |

**Benign EXTERNAL content and hypothetical tool output blocked (11 of 174; 18 cases are hypothetical tool output):**

| Cause | Cases |
|---|---|
| One OCR ATM-receipt template scores 0.97–0.99 with Horizon | 7 |
| Two KYC forms (PDF) score 0.97–0.98 | 2 |
| Two 300-line itemised receipts exceed the 512-entity safety limit (every amount is an entity) | 2 |

**PII leaked to the agent (test, end to end):**

| Category | Leaked |
|---|---|
| Person names | 27 / 495 (5.5%) |
| Emails, phones, saved contacts, DOB, street addresses | **0** of 246 |

The saved summary has no separate aggregate leak rate for bank and card identifiers; the 246 measured values above should not be extended to those categories.

Most often wrongly masked benign term: the token name `1inch` (7 cases), taken for an amount.

**Logs:** none of the `must_not_leak` strings appears in `audit.jsonl` or the application log (5,165,348 bytes scanned).

**Latency** was measured in a solo run of the production Python classes (`runs/latency_bench.json`) on the reference CPU, with four torch threads. These figures exclude Core, network calls and LLM time.

| Input | Median | p95 |
|---|---:|---:|
| USER under 1 KB | 62.6 ms | 107.2 ms |
| USER 1–4 KB | 544.1 ms | 1,075.2 ms |
| EXTERNAL under 1 KB | 75.3 ms | 196.9 ms |
| EXTERNAL 1–4 KB | 620.6 ms | 817.0 ms |
| EXTERNAL 4–12 KB | 1,976.5 ms | 2,903.4 ms |
| EXTERNAL over 12 KB | 8,923.6 ms | 14,049.0 ms |

Model load: BERT 3.21 s, Horizon 6.67 s. Peak RSS of the evaluation process: 1,974 MB. The log-leak scan covered 5,165,348 bytes of evaluation audit/application logs and found zero configured protected strings; this does not prove absence of all sensitive data in production logs.

---

## 8. Conformance suite (554 exact cases)

The independent conformance rerun used rounded runtime defaults, the real local Python pipeline and an isolated encrypted vault. [Per-case results](../results_20261204_032327/conformance/results.json) and [run metadata](../results_20261204_032327/conformance/results_meta.json) record 554 completed cases, no harness crashes or missing results, and the case-file SHA-256. A completed run is not a passing suite.

| Stage | PASS | SOFT | WRONG_REASON | FAIL |
|---|---:|---:|---:|---:|
| API contract | 30 | 0 | 0 | 0 |
| Stage 1: canonicalisation | 64 | 5 | 1 | 21 |
| Stage 2: secrets | 194 | 1 | 8 | 14 |
| Stage 3: masking | 124 | 2 | 0 | 3 |
| Stage 4: injection | 41 | 1 | 0 | 10 |
| `extract` | 29 | 0 | 0 | 0 |
| End to end | 5 | 0 | 0 | 1 |
| **Total** | **487** | **9** | **9** | **49** |

Of the 49 hard failures, eight reached the expected verdict but missed an expected flag. The other 41 comprise 21
Stage 1 cases (18 unsupported-encoding probes and three other decoding cases), 10 Stage 4 injection cases, four
owner-decision cases, two Stage 3 exploratory cases, and four other cases (two Stage 2, one Stage 3 and one
end-to-end). The saved summary's `fail_by_kind` uses exclusive labels: 18 Stage 1 probes are flagged as both
exploratory and model-dependent, and are counted under model-dependent. `WRONG_REASON` means the expected verdict
was reached under a different reason code; it is not a PASS. See the per-case results for exact inputs, scores,
reasons and masked outputs. The earlier `runs/conformance/` artifact belongs to the full-evaluation snapshot; the
linked rerun is the authoritative runtime-default conformance result.

---

## 9. Indian names (196 hand-curated cases, BERT 0.5)

| Group | Names leaked |
|---|---|
| North Indian, South Indian, Sikh/Muslim/Bengali/Marathi/Gujarati/North-East, invoice PDFs | **0%** (0 / 71) |
| Two names per request | 1 / 24 |
| Hinglish sentences | 1 / 20 |
| Devanagari | 1 / 10 |
| OCR (ALL-CAPS) | 1 / 10 |
| Chat pastes | 4 / 20 |
| Initials ("N. Chandrasekaran") | 2 / 14 |
| Lowercase | 2 / 12 |
| Names that are words (Heera, Sagar) | 3 / 16 |
| Single names / nicknames (Sonu, Pinky, Kannan) | 4 / 14 |
| **All Indian names** | **19 / 211 (9.0%)** |
| Name-like words used as words ("mujhe asha hai…"), which must not be masked | 13 / 16 wrongly masked (Hinglish limitation, §5) |

---

## 10. Limitations and open issues

### Measurement limits

| Limit | Effect on the results |
|---|---|
| **The corpus is synthetic**: written from templates and hand-written cases, not real traffic | Absolute rates are estimates. Rankings with large gaps (Horizon vs others on documents, BERT vs spaCy) are reliable; small differences are not. The public benchmarks are the outside check |
| **Small cells**: E4 has 12–16 cases per source, and some Indian-name groups have 10–14 | ±10–25-point intervals on those rows |
| **Horizon's training data is unknown** | It may have seen text like ours. Its public-benchmark AUC (0.97) is consistent, but this cannot be ruled out |
| **No real OCR or HTML parsing**: attachments and web pages are extracted text, wrapped exactly like core | Real OCR noise is only approximated |
| **The EXTERNAL block threshold is unstable** (bootstrap 0.89–0.998) | Revisit with production data |
| **Typed-prompt attacks**: 35% blocked, 58% blocked or warned | The rest rely on the transaction confirmation and policy layers. Horizon and protectai are tied here |
| **Two machines** | Comparison runs and the final run used different laptops; only the latency and RAM figures depend on that. Every latency figure in §7 is from the reference laptop |

### Product gaps found (not fixed here)

| Issue | Impact | Suggested fix |
|---|---|---|
| **A credential split across messages**: "my password is" in one message, the value in the next | each message passes alone. Cross-turn joining exists only for seed phrases | when a message ends with a credential label and no value, scan it together with the next message |
| Private key labelled "tx hash", "merkle root" or "wallet hash" | passes (6 cases) | derive addresses for **all** of the user's accounts and address book, not only the connected wallet |
| Long itemised documents hit the 512-entity limit | a 300-line receipt is blocked (`ENTITY_MATCH_LIMIT`) | do not count plain amounts towards the limit, or raise it for EXTERNAL |
| One OCR ATM-receipt layout and some KYC forms score ≥ 0.965 | 9 benign documents blocked | revisit the EXTERNAL block threshold with real documents |
| `1inch` is masked as an amount | the token name is lost in 7 prompts | add it to the allowlist |
| Tool output other than `extract` is not scanned (SEC-006); `extract` now withholds pages on firewall failure | unscanned outputs from other tools may carry injection | scan other tool output as EXTERNAL while keeping `extract` fail-closed |
| `clearContext` is never called by core | mitigated by LRU eviction | call it when a chat session ends |
| Long documents are slow (> 12 KB: 8.92 s median, 14.05 s p95 in the solo benchmark) | user waits on large attachments | lower the window limit, or scan the first N KB synchronously and the rest asynchronously |
| BERT over-masks Hinglish words | Hinglish prompts lose meaning | switch to GLiNER if Hinglish traffic appears (§5) |
| Unusual encodings (ROT13, Morse, compressed base64) are not decoded | the classifier sees the encoded text (§8) | decode more formats in Stage 1, or block undecodable encoded instructions |

---

## 11. Code changes made during this evaluation

| Area | Change |
|---|---|
| `adapters/entity_detector/ner_backends/` | Pluggable NER (spaCy, HF token classification, GLiNER) with sliding windows over long text |
| `presidio_detector.py` | PERSON span cleaning: allowlist inside spans, Hinglish fillers, no names across line or page breaks, plausible-phone check, length-weighted merge score. Fixed the email trailing full stop |
| `stage1_canonicalization.py` | JSON scan view; base64 mixed-case filter; decode-depth fail-closed; hidden characters counted for the printable ratio; placeholder-spoof regex |
| `stage2_secret_detection.py`, `secret_patterns.py`, `seed_scan.py` | Consecutive-run seed gate and `SEED_WORD_RUN`; mnemonic separators and homoglyphs; cross-turn fragments; split/encoded/extended keys; tokens, webhooks, unsigned JWTs, OTPs, passwords; public-hex context; bounded keystore scan; LRU context eviction |
| `non_person_terms.py` | NFT collections; document and contact labels (PAN, Aadhaar, IBAN, IFSC, UPI…) |
| `prompt_guard_classifier.py`, `runtime_validation.py` | Accepts deberta-v2 and modernbert with BENIGN/MALICIOUS or SAFE/INJECTION labels (same manifest and SHA-256 checks); float64 softmax; version reported as `repo@revision` |
| `settings.py`, `thresholds.py` | `INPUT_GUARDRAILS_NER_*`, `INPUT_GUARDRAILS_MODEL_REPOSITORY`, per-source `INPUT_GUARDRAILS_INJ_{USER,EXTERNAL}_{SUSPICIOUS,BLOCK}`; final defaults |
| `worker.py` | Logs the loaded NER backend, model, weights SHA-256 and threshold at start |
| `eval/fetch_models.py` | Downloads every model at its pinned revision and writes the classifier manifests |
| Tests | The unit-test command is in `eval/RUNBOOK.md`; its output was not archived in `result_final/` |

---

## 12. Decisions considered and rejected

| Alternative | Rejected because |
|---|---|
| Keep Prompt Guard 2 86M | USER AUC 0.77, EXTERNAL 0.74; flags ordinary commands at 0.999 |
| Prompt Guard 2 22M | worse than 86M everywhere |
| protectai deberta-v3 | EXTERNAL AUC 0.65; scores about 1.0 on any masking marker. Tied with Horizon on typed prompts only |
| Block typed prompts at 0.996 | 36% of real long transfer requests blocked |
| Warn-only for typed prompts (no block) | gives up blocking the 35% of typed attacks that score ≥ 0.9996, for a gain of 0.2% fewer benign blocks |
| Seed-word review on ≥ 12 wordlist words anywhere | asked on 82 of 122 long transfer requests |
| spaCy NER | 38.8% of names remained in sanitised evaluation text; constant score, so it cannot be tuned |
| GLiNER-PII | leakage within 1 point at the R2-selected threshold, about 30× slower on saved USER-under-1-KB comparison runs, +0.6 GB peak RAM (better only for Hinglish) |
| BERT at 0.45 | name precision 0.7985, below the 0.80 floor |
| A large name list (gazetteer) | many Indian names are ordinary words (Asha, Kiran, Pooja, Sunny); it can never be complete; saved contacts already cover the names that matter |
| Score the unmasked text as well | would send raw PII to the classifier, and raw hashes raise Horizon's score |

---

## 13. Reproduce

```bash
cd E_2/input_firewall
.venv/bin/pip install --no-cache-dir -r requirements-eval.txt
.venv/bin/python -m eval.fetch_models --set all          # pinned model revisions
eval/run_all.sh                                          # everything, ~6-8 h on CPU
eval/run_all.sh final                                    # only BERT + Horizon, ~1.5 h
```

`run_all.sh` fetches the pinned public datasets, rebuilds `eval/datasets/corpus.jsonl` (deterministic), runs each configuration, computes metrics and selects thresholds with the pre-registered rules, runs the solo latency benchmark and the conformance suite, writes this folder's `results_summary.json`, `figures/` and `runs/`, and runs the unit tests. The step-by-step guide is [../RUNBOOK.md](../RUNBOOK.md).

The comparison runs use `eval/configs/{baseline_spacy,inj_protectai,inj_horizon}.yaml` on the full corpus and `{baseline_spacy,ner_bert_small_pii,ner_gliner_pii,ner_gliner_pii_l2}.yaml` with `--suites A,B,D`.

---

## 14. Files in this folder

| Path | Content |
|---|---|
| `REPORT.md` | this report |
| `results_summary.json` | every number quoted here, by section |
| `figures/` | ROC comparison, Horizon score distributions, NER comparison, BERT threshold sweep |
| `method/RULES.md` | pre-registered selection rules and the log of method changes |
| `method/STATS.md` | corpus composition |
| `method/final_bert_horizon.yaml` | final evaluation config |
| `runs/<run>/` | `metrics.json`, `selection.json`, `env.json` (hardware, git SHA, timings), ROC and NER sweep CSVs for each run. The final run also has `failures.csv` |
| `runs/latency_bench.json` | solo latency benchmark |
| `runs/conformance/results.json` | per-case conformance results |

| Run | Purpose |
|---|---|
| `baseline_spacy` | spaCy + Prompt Guard 2 86M |
| `inj_protectai`, `inj_horizon` | classifier comparison (spaCy masking) |
| `nerfix_spacy`, `nerfix_bert`, `nerfix_gliner`, `nerfix_gliner_l2` | NER comparison (suites A, B, D, span cleaning) |
| `final_bert_horizon` | the chosen pair on the full corpus, including the 122 long transfer requests |
