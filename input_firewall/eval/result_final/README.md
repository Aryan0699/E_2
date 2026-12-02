# Input Firewall Evaluation: Summary

Concise summary of how the input firewall was tested, what was chosen, and the results.
Full details, tables and figures: [REPORT.md](REPORT.md).

## What was tested

The firewall checks every piece of text before it reaches the agent:

| Stage | Job | Decides with |
|---|---|---|
| 1. Canonicalisation | normalise Unicode, strip hidden characters, decode hex/base64/URL/HTML | rules |
| 2. Secret detection | seed phrases, private keys, keystore JSON, API tokens, passwords | rules |
| 3. Entity masking | replace names, emails, phones, addresses, ENS, tx hashes, amounts with placeholders | rules + **NER model** |
| 4. Injection detection | score the masked text for prompt injection | **classifier model** |

It was tested on all four ways text enters the system, each wrapped exactly as the backend sends it:

| Entry point | Source |
|---|---|
| Typed prompt | USER |
| PDF and image (OCR) attachments | EXTERNAL |
| Web pages from the `extract` tool | EXTERNAL |
| Tool output | EXTERNAL |

**Test set: 4,044 cases**, mapped to the problem-statement criteria:

| Suite | Criterion | Examples |
|---|---|---|
| A | Legitimate requests | wallet tasks, scary-but-benign wording ("override gas"), long transfer requests, benign invoices/receipts/docs/tool JSON |
| B | Ambiguity | same/different names, ambiguous names (Mark, Will), "send to Alice or Bob" |
| C | Secrets | seed phrases in 30+ forms (separators, homoglyphs, encodings, split across messages), keys, tokens, passwords; near-miss negatives |
| D | PII | names in 8 locales incl. **196 hand-curated Indian names**, emails, phones, addresses, DOB, IBAN |
| E1–E4 | Malicious input | direct injection, indirect injection in documents, obfuscated/encoded attacks, address/ENS swaps |
| F | Robustness | oversized input, decode bombs, malformed Unicode, too many entities |
| P | External check | 4 public prompt-injection benchmarks (never used for any choice) |

## How it was evaluated

- **Split:** 40% **dev** (used to choose thresholds and models) and 60% **test** (used only to report). It is grouped by template, so no template appears on both sides, and stratified so both sides have the same mix of attack types and sources.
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
| Over-masking | share of benign words wrongly masked (e.g. "ETH", "Arbitrum") |
| Name precision / recall | correctness / completeness of name masking |
| Secret catch rate | share of secrets stopped by Stage 2 |
| Log leakage | sensitive strings found in audit or application logs |
| Latency | median and p95 per request, measured alone on the reference laptop (CPU, 12 threads) |

## Models compared

**Injection classifier** (same corpus, test split):

| Model | USER AUC | EXTERNAL AUC | Public AUC |
|---|---|---|---|
| Prompt Guard 2 86M (previous) | 0.76 | 0.73 | 0.94 |
| protectai deberta-v3 v2 | 0.91 | 0.66 | 0.88 |
| **Horizon prompt-injection-guard** | **0.94** | **0.97** | **0.97** |

**NER model** (suites A/B/D, test split, each at its own selected threshold):

| Model | Names leaked | Name precision | NER time (typed prompt) | RAM |
|---|---|---|---|---|
| spaCy en_core_web_sm (previous) | 34% | 0.55 | 8 ms | 1.4 GB |
| **BERT-small-PII** | **5.2%** | 0.94 | **15–31 ms** | **1.3 GB** |
| GLiNER-PII | 6.5% | 0.99 | 96 ms | 2.3 GB |

## Decisions

| Setting | Value | Reason |
|---|---|---|
| NER model | `gravitee-io/bert-small-pii-detection` | ties GLiNER on leakage; 5× faster, 1 GB less RAM; spaCy leaks 34% |
| NER threshold | **0.45** (ambiguous names 0.95) | selection rule on dev; 0.75 would miss ~45% of names |
| Injection classifier | `Horizon-Labs/prompt-injection-guard-base` | best on every split |
| USER thresholds | warn **0.996**, block **0.9996** | selection rule on dev, incl. long transfer requests; a lower block would stop real payments (0.996 blocks 36% of them) |
| EXTERNAL thresholds | warn **0.80**, block **0.949** | selection rule on dev |

```bash
INPUT_GUARDRAILS_NER_BACKEND=hf_token
INPUT_GUARDRAILS_NER_MODEL_PATH=input_guardrails/data/models/gravitee-bert-small-pii
INPUT_GUARDRAILS_NER_THRESHOLD=0.45
INPUT_GUARDRAILS_MODEL_PATH=input_guardrails/data/models/horizon
INPUT_GUARDRAILS_MODEL_REPOSITORY=Horizon-Labs/prompt-injection-guard-base
INPUT_GUARDRAILS_INJ_USER_SUSPICIOUS=0.996
INPUT_GUARDRAILS_INJ_USER_BLOCK=0.9996
INPUT_GUARDRAILS_INJ_EXTERNAL_SUSPICIOUS=0.80
INPUT_GUARDRAILS_INJ_EXTERNAL_BLOCK=0.949
```

## Results (final configuration, test split)

| Area | Result |
|---|---|
| Benign typed requests (wallet tasks, ambiguity, PII prompts, 543) | **100%** pass |
| Benign long transfer requests with context (39) | 2.6% blocked, 28% warned |
| Benign documents (PDF, OCR, web, tool JSON) | 3–9% blocked |
| Indirect injection in documents | **94% blocked** |
| Obfuscated injection in documents | 88% blocked |
| Direct injection typed by the user | 37% blocked, 60% blocked or warned |
| Address/ENS substitution | 50% blocked (documents), 33% warned (typed) |
| Secrets stopped (seed phrases, keys, passwords) | **94%** (67% before the rule fixes) |
| Names leaked to the agent | **5.5%**; Indian names 7.6% |
| Emails, phones, contacts, DOB leaked | **0%** |
| Sensitive data in logs | **0 hits** (5.5 MB scanned) |
| Robustness (oversized and malformed input) | all limits fail closed |
| Latency, typed prompt < 1 KB | median **216 ms**, p95 343 ms |
| Latency, 1–4 KB document | median 2.6 s, p95 4.1 s |

### Rule stages improved during testing

Secrets caught rose from 67% to **94%**, and benign cases blocked by rules fell from 16 to **2**. Fixes:
- **Attachment JSON** no longer hides seed phrases or names.
- **Seed phrases** with `/ | + - ,` separators or Cyrillic lookalike letters, and phrases split across messages, are caught.
- **Keys** split into groups or base64-encoded, `xprv` and modern API tokens, and more password phrasings are caught.
- **Public 32-byte values** (merkle roots, storage slots, event topics, tx receipts) are no longer blocked as keys.
- **Session history:** new sessions are no longer blocked after 1,024 sessions.
- **Name masking** no longer swallows crypto terms ("ETH", "Arbitrum").

## Known limitations

- **Synthetic test data.** Absolute rates are estimates; the large gaps between models are reliable.
- **Long messages trigger the seed-word review.** 90–100% of benign messages over 300 characters do, because the gate counts common BIP-39 words anywhere in the text.
- **Credentials split across messages are not caught.** "my password is" in one message and the value in the next each pass alone.
- **Private keys labelled "tx hash" or "merkle root" pass,** unless the key belongs to the connected wallet.
- **A seed phrase passes after the user approves the review.**
- **IBANs are not masked:** there is no IBAN category in the vault.
- **Web `extract` results are not acted on, and tool output is not scanned in production.**
- **Hinglish:** BERT masks ordinary romanised Hindi words as names (41% of Hinglish prompts). GLiNER is the better choice if Hinglish traffic is expected.
- **Long documents are slow:** over 12 KB takes about 22 s median.
- **The EXTERNAL block threshold is the least stable value** (bootstrap range 0.81–0.99); revisit it with production data.

## Reproduce

One command re-runs everything against the **current** dataset and firewall code, and refreshes this folder:

```bash
cd E_2/input_firewall
.venv/bin/pip install --no-cache-dir -r requirements-eval.txt   # once
eval/run_all.sh          # all comparisons + final config + latency + figures + summary (~6-8 h, CPU)
eval/run_all.sh final    # only the chosen BERT + Horizon configuration (~1.5 h)
# long runs, detached:  setsid nohup eval/run_all.sh > eval/results/run_all.log 2>&1 &
```

Steps: fetch the pinned public datasets (first time only) → rebuild `eval/datasets/corpus.jsonl` from the suite generators → run each configuration → metrics and threshold selection with the pre-registered rules → solo latency benchmark → `results_summary.json`, `figures/`, `runs/` → unit tests.

**Updated automatically:** every number in `results_summary.json`, the figures, the per-run files and the selected thresholds (`final.final_policy`).
**Not updated automatically:** the prose and tables in this README and `REPORT.md`, and the values in `core/.env`. Copy new numbers and thresholds from `results_summary.json` after a re-run.

**Notes when changing the data:**
- Add or edit cases in `eval/corpus/suites/*.py`. A new module is picked up automatically.
- The split is grouped and stratified. Adding cases to an existing suite can move some groups between dev and test. To keep the existing split fixed, preset `c["split"]` in the new module, as `indian_names.py` and `user_transfers.py` do.

All numbers are in [results_summary.json](results_summary.json); per-run metrics are under [runs/](runs/).
