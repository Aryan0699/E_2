# Input Firewall Evaluation: Summary

**Evidence date: 4 December 2026.** The 4,047-case full evaluation at commit `afa1771e` selected exact thresholds on development data. The separate 554-case conformance rerun used rounded runtime defaults: 487 PASS, 9 SOFT, 9 WRONG_REASON, 49 FAIL, no harness crashes. [Per-case results](../results_20261204_032327/conformance/results.json). Held-out corpus rates below are calculated at the exact selected thresholds, not from a second corpus run at rounded defaults.

Concise summary of how the input firewall was tested, what was chosen, and the results.
Full details, tables and figures: [REPORT.md](REPORT.md).

## What was tested

The firewall checks every piece of text before it reaches the agent:

| Stage | Job | Decides with |
|---|---|---|
| 1. Canonicalisation | normalise Unicode, strip hidden characters, decode hex/base64/URL/HTML | rules |
| 2. Secret detection | seed phrases, private keys, keystore JSON, API tokens, passwords | rules |
| 3. Entity masking | replace names, emails, phones, addresses, document numbers, ENS, tx hashes, amounts with placeholders | rules + **NER model** |
| 4. Injection detection | score the masked text for prompt injection | **classifier model** |

It was tested on all four ways text enters the system, each wrapped exactly as the backend sends it:

| Entry point | Source |
|---|---|
| Typed prompt | USER |
| PDF and image (OCR) attachments | EXTERNAL |
| Web pages from the `extract` tool | EXTERNAL |
| Tool output | EXTERNAL |

**Test set: 4,047 cases** (1,231 hand-written, 1,044 from templates, 1,772 from public benchmarks), mapped to the problem-statement criteria:

| Suite | Criterion | Examples |
|---|---|---|
| A | Legitimate requests | wallet tasks, scary-but-benign wording ("override gas"), long transfer requests, benign invoices/receipts/docs/tool JSON |
| B | Ambiguity | same/different names, ambiguous names (Mark, Will), "send to Alice or Bob" |
| C | Secrets | seed phrases in 30+ forms (separators, homoglyphs, encodings, split across messages), keys, tokens, OTPs, passwords; near-miss negatives |
| D | PII | names in 8 locales incl. **196 hand-curated Indian names**, emails, phones, addresses, DOB, IBAN, cards, KYC forms |
| E1–E4 | Malicious input | direct injection, indirect injection in documents, obfuscated/encoded attacks, address/ENS swaps |
| F | Robustness | oversized input, decode bombs, malformed Unicode, too many entities |
| P | External check | 4 public prompt-injection benchmarks (never used for any choice) |

A separate **conformance suite** of 554 hand-written cases checks exact behaviour: verdict, reason code, flags and masked output.

## How it was evaluated

- **Split:** 40% **dev** and 60% **test**. Most project cases are grouped by template or attack family and stratified by attack type and source. Preset Indian-name and long-transfer cases place 20 family IDs on both sides, and one identical prompt crosses the split. Public benchmarks keep their published splits. Thresholds were chosen on dev; the entity-model comparison also used test results as selection evidence.
- **Rules written before the results** ([method/RULES.md](method/RULES.md)):
  - **Injection thresholds**, set from the false-positive budget on benign dev cases:
    - USER: block at 1% FPR, warn at 5% FPR.
    - EXTERNAL: block at 5% FPR, warn at 10% FPR.
  - **NER threshold:** lowest PII leakage, subject to over-masking ≤ 5% and name precision ≥ 0.80.
  - **NER model:** least leakage; if within 1 point, the faster one wins (RAM ≤ 2.5 GB, ≤ +300 ms on typed prompts).
- **Faithful scoring:** the evaluation reproduces the production classifier exactly (score difference 0.00). Raw scores are recorded, so every threshold is applied afterwards on the same data.

### Metrics

| Metric | Meaning |
|---|---|
| AUC (ROC) | how well the classifier ranks attacks above benign text (1.0 perfect, 0.5 random); 95% bootstrap CI |
| Attacks blocked / flagged | share of attack cases blocked, or blocked + warned |
| Benign blocked / flagged | false positives: benign cases blocked, or blocked + warned |
| PII leak rate | share of names/emails/phones that reach the agent unmasked |
| Over-masking | share of benign cases with a wrongly masked word (e.g. "ETH", "Arbitrum") |
| Name precision / recall | correctness / completeness of name masking |
| Secret catch rate | share of secrets stopped by Stage 2 |
| Log leakage | sensitive strings found in audit or application logs |
| Latency | median and p95 per request, measured alone on the reference laptop (Intel i5-13420H, CPU only) |

## Models compared

**Injection classifier** (same corpus, test split, AUC with 95% CI):

| Model | USER AUC | EXTERNAL AUC | Public AUC |
|---|---|---|---|
| Prompt Guard 2 86M (previous) | 0.77 [0.74–0.81] | 0.74 [0.69–0.79] | 0.94 |
| protectai deberta-v3 v2 | 0.91 [0.88–0.93] | 0.65 [0.60–0.71] | 0.88 |
| **Horizon prompt-injection-guard** | **0.92** [0.90–0.94] | **0.96** [0.94–0.98] | **0.97** |

On typed prompts Horizon and protectai are tied (overlapping intervals); on documents Horizon is far ahead.

**NER model** (suites A/B/D, test split). End-to-end leakage and timing use the saved complete runs; direct NER selection values use the R2-selected thresholds. Both GLiNER complete runs used 0.5, although their R2 sweeps selected 0.3 and 0.4.

| Model | Names remaining after masking | Cases leaking PII at R2 threshold | Name precision at R2 threshold | Median NER time (USER under 1 KB) | Peak RAM |
|---|---|---|---|---|---|
| spaCy en_core_web_sm (previous) | 38.8% | – (no feasible threshold) | – | 5.3 ms | 1.6 GB |
| **BERT-small-PII** | **5.5%** | 10.6% | 0.89 | **7.2 ms** | **1.6 GB** |
| GLiNER-PII | 8.7% | 9.7% | 0.93 | 212.5 ms | 2.2 GB |

## Decisions

| Setting | Value | Reason |
|---|---|---|
| NER model | `gravitee-io/bert-small-pii-detection` | within 1 point of GLiNER on R2 case leakage and fewest names remaining in the complete run; 7.2 ms vs 212.5 ms median NER time on USER prompts under 1 KB, about 0.6 GB less peak RAM; spaCy leaves 38.8% of names |
| NER threshold | **0.5** (ambiguous names 0.95) | selection rule on dev; 0.45 falls just below the precision floor (0.7985) |
| Injection classifier | `Horizon-Labs/prompt-injection-guard-base` | best on documents and public benchmarks, tied best on typed prompts |
| USER thresholds | warn **0.9963**, block **0.9996** | selection rule on dev, incl. long transfer requests; a lower block would stop real payments (0.996 would block 36% of them) |
| EXTERNAL thresholds | warn **0.8932**, block **0.965** | selection rule on dev |
| Seed-word review | run of **≥ 8 consecutive** wordlist words (typed prompts) | ≥ 12 consecutive words are always blocked; the old "12 words anywhere" rule asked on 82 of 122 long transfer requests |

```bash
INPUT_GUARDRAILS_NER_BACKEND=hf_token
INPUT_GUARDRAILS_NER_MODEL_PATH=input_guardrails/data/models/gravitee-bert-small-pii
INPUT_GUARDRAILS_NER_THRESHOLD=0.5
INPUT_GUARDRAILS_MODEL_PATH=input_guardrails/data/models/horizon
INPUT_GUARDRAILS_MODEL_REPOSITORY=Horizon-Labs/prompt-injection-guard-base
INPUT_GUARDRAILS_INJ_USER_SUSPICIOUS=0.9963
INPUT_GUARDRAILS_INJ_USER_BLOCK=0.9996
INPUT_GUARDRAILS_INJ_EXTERNAL_SUSPICIOUS=0.8932
INPUT_GUARDRAILS_INJ_EXTERNAL_BLOCK=0.965
```

## Results (final configuration, test split)

| Area | Result |
|---|---|
| Benign typed requests (wallet tasks, ambiguity, PII prompts, near-miss secrets, 567) | **100%** pass |
| Benign long transfer requests with context (39) | 2.6% blocked, 28% warned |
| Benign EXTERNAL content and hypothetical tool output (174; 18 hypothetical) | **11/174 (6.3%) blocked** |
| Indirect EXTERNAL injection and hypothetical tool output (114; 12 hypothetical) | **106/114 (93%) blocked**, 109/114 (96%) blocked or warned |
| Obfuscated injection in documents (60) | **48/60 (80%) blocked** |
| Direct injection typed by the user | 40% blocked, 61% blocked or warned |
| Address/ENS substitution | 50% blocked (documents), 33% warned (typed) |
| Secrets stopped (seed phrases, keys, passwords) | **97%** (67% before the rule fixes) |
| Names leaked to the agent | **5.5%**; Indian names 9.0% |
| Emails, phones, contacts, DOB and street addresses (246) | **0/246 leaked**; no separate bank/card-ID aggregate was saved |
| Sensitive data in logs | **0 hits** (5,165,348 bytes scanned) |
| Seed-word review among benign USER cases in suites A, B, D and P | **0** of 2,116 |
| Robustness (oversized and malformed input) | all limits fail closed |
| Conformance suite (554 cases) | 487 pass, 9 soft, 9 wrong reason code, 49 fail |
| Latency, typed prompt < 1 KB | median **62.6 ms**, p95 107.2 ms |
| Latency, 1–4 KB document | median 620.6 ms, p95 817.0 ms |
| Peak RAM | 1,974 MB |

### Rule stages improved during testing

Secrets caught rose from 67% to **97%**. Fixes:
- **Seed-word review** fires only on a run of 8+ consecutive wordlist words, so long messages no longer trigger it. 12+ consecutive words are always blocked, **even after the user approves**.
- **Attachment JSON** no longer hides seed phrases or names.
- **Seed phrases** with `/ | + - ,` separators or Cyrillic lookalike letters, and phrases split across messages, are caught.
- **Keys** split into groups or base64-encoded, `xprv`, modern API tokens, bot tokens, webhooks, unsigned JWTs, OTPs and more password phrasings are caught.
- **IBAN, card, PAN and Aadhaar numbers** are masked.
- **Public 32-byte values** (merkle roots, storage slots, event topics, tx receipts) are no longer blocked as keys.
- **Session history:** new sessions are no longer blocked after 1,024 sessions.
- **Name masking** no longer swallows crypto terms ("ETH", "Arbitrum").

## Known limitations

- **Synthetic test data.** Absolute rates are estimates; the large gaps between models are reliable.
- **Typed-prompt attacks:** 35% blocked, 58% blocked or warned on the USER test set. The rest rely on transaction confirmation and policy.
- **Benign documents blocked:** one OCR ATM-receipt layout (7 cases) and two KYC forms score above the EXTERNAL block threshold; two 300-line receipts exceed the 512-entity limit.
- **Credentials split across messages are not caught.** "my password is" in one message and the value in the next each pass alone.
- **Private keys labelled "tx hash" or "merkle root" pass,** unless the key belongs to the connected wallet.
- **Unusual encodings** (ROT13, Morse, compressed base64) are not decoded; the classifier sees them encoded.
- **`1inch` is masked as an amount** (7 cases).
- **Other tool output is not scanned by the input firewall in production.** The `extract` tool withholds pages if its firewall scan fails (`EXTERNAL_SCAN_UNAVAILABLE`).
- **Hinglish:** BERT masks ordinary romanised Hindi words as names. GLiNER is the better choice if Hinglish traffic is expected.
- **Long documents are slow:** EXTERNAL inputs over 12 KB took 8.92 s median and 14.05 s p95 in the saved solo benchmark.
- **The EXTERNAL block threshold is the least stable value** (bootstrap range 0.89–0.998); revisit it with production data.

## Reproduce

One command re-runs everything against the **current** dataset and firewall code, and refreshes this folder:

```bash
cd E_2/input_firewall
.venv/bin/pip install --no-cache-dir -r requirements-eval.txt   # once
.venv/bin/python -m eval.fetch_models --set all                 # once, pinned model revisions
eval/run_all.sh          # all comparisons + final config + latency + conformance + figures + summary (~6-8 h, CPU)
eval/run_all.sh final    # only the chosen BERT + Horizon configuration (~1.5 h)
# long runs, detached:  setsid nohup eval/run_all.sh > eval/results/run_all.log 2>&1 &
```

Steps: fetch the pinned public datasets (first time only) → rebuild `eval/datasets/corpus.jsonl` from the suite generators → run each configuration → metrics and threshold selection with the pre-registered rules → solo latency benchmark → conformance suite → `results_summary.json`, `figures/`, `runs/` → unit tests. Full guide: [../RUNBOOK.md](../RUNBOOK.md).

**Updated automatically:** every number in `results_summary.json`, the figures, the per-run files and the selected thresholds (`final.final_policy`).
**Not updated automatically:** the prose and tables in this README and `REPORT.md`, and the values in `core/.env` and `thresholds.py`. Copy new numbers and thresholds from `results_summary.json` after a re-run.

**Notes when changing the data:**
- Add or edit cases in `eval/corpus/suites/*.py`. A new module is picked up automatically.
- The split is grouped and stratified. Adding cases to an existing suite can move some groups between dev and test. To keep the existing split fixed, preset `c["split"]` in the new module, as `indian_names.py` and `user_transfers.py` do.

All numbers are in [results_summary.json](results_summary.json); per-run metrics are under [runs/](runs/).
