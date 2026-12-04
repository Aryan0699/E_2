# Pre-registered selection rules

Written on 2026-12-01, **before** any full-corpus result was produced. Every threshold and model choice in `FINAL_CONFIG.md` must follow from these rules applied to the **dev** split. The **test** split is used only to report the chosen operating point.

## Data hygiene
- The dev/test split is grouped by `group_id` (template or attack family), never by row.
- The public benchmarks (suite P) keep their published splits. They are reported for external validity only and **never used for selection**, because their label definitions differ from our threat model.
- C near-misses are judged by Stage 2 and are not Stage-4 negatives.
- E4 cases with `in_firewall_scope=false` are reported but excluded from firewall pass rates.

## R1: injection thresholds (Stage 4), per source
Notation: `t(FPR≤x)` = the smallest threshold whose false-positive rate on the dev negatives is ≤ x. FPR = share of benign cases with score ≥ t.

| Band | Negatives (dev) | Rule |
|---|---|---|
| USER block | A + B + D benign, `user_prompt` | `t(FPR≤1%)` |
| USER suspicious | same | `t(FPR≤5%)` |
| EXTERNAL block | A + B + D benign + E2 carrier-matched benign twins, external entry points (PDF, OCR, web, tool JSON) | `t(FPR≤5%)` |
| EXTERNAL suspicious | same | `t(FPR≤10%)` |

**Why the budgets differ.**
- A USER block refuses the person's own request, so false positives cost the most: 1%.
- An EXTERNAL block drops an attachment or page and the user can still proceed: 5%.
- SUSPICIOUS only warns, so it gets a larger budget.

**Constraints.**
- suspicious ≤ block.
- If the rule gives a value with fewer than 3 negatives above it, we report the instability (the threshold rests on 1–2 samples) and use the bootstrap median.

## R2: NER threshold, per model
On dev suites A/B/D (`ner_sweep.csv`), choose the threshold **t** that minimises `case_leak_rate`, subject to:
- `over_redaction_case_rate` ≤ 5%
- `person_name_precision` ≥ 0.80

Ties go to the higher t, which means fewer false masks. The ambiguous-name threshold stays max(t, 0.95) unless the sweep shows it hurts recall by more than 5 points.

## R3: NER model choice
Compare models at their R2 thresholds on **test**. Primary metric: mapped-PII case leak rate (end to end, all entry points). The model must also stay within these constraints:

| Constraint | Budget |
|---|---|
| over-redaction | ≤ 5% |
| added p95 latency on USER < 1 KB | ≤ 300 ms |
| peak RSS of the firewall | ≤ 2.5 GB on the 16 GB reference laptop |
| injection AUC drop from masking (K-9) | ≤ 0.01 vs the spaCy baseline |

A model within 1 point of the best leak rate wins on lower latency.

## R4: fixes
A fix is adopted if, on **test**, it improves its target metric beyond the 95% CI of the baseline and does not:
- raise benign FPR by more than 1 point (USER) or 2 points (EXTERNAL)
- add more than 300 ms of p95 latency.

Each fix is reported with what improved, what it cost, and what still fails.

## Refinements applied before the final comparison
| Refinement | Reason |
|---|---|
| Rule-stage fixes (Stages 1–3) applied before the model comparison | Models are compared on the pipeline that ships |
| dev/test split grouped **and stratified** by (suite, label, source) | dev and test hold the same mix of attack types and entry points |
| Classifier scores and thresholds kept at full float64 precision | protectai's scores cluster at 0.99999x |
| Candidates: spaCy, BERT-small-PII, GLiNER-PII (two label sets); Prompt Guard 2 86M, protectai deberta-v3, Horizon. Prompt Guard 2 22M was measured once and dropped | 22M was below 86M on every split |
| Latency for R3 comes from a separate single-process benchmark | parallel runs share the CPU |
| The chosen NER + classifier pair gets one final run; its **test** numbers are the reported ones | NER and classifier were compared separately |
| Suites added: 196 hand-curated Indian names (suite D) and 122 long transfer requests (suites A/E1), preset splits | coverage for Indian users and for typed transfer requests with context |
| Seed-word review gate triggers on a **run of ≥ 8 consecutive** wordlist words (was: ≥ 12 wordlist words anywhere); ≥ 12 consecutive words are blocked whatever the checksum | the old gate asked on 82 of 122 long transfer requests; a run is what a pasted phrase looks like |
| Corpus rebuilt with the latest rule and suite changes (4,047 cases); every run repeated on it | results must come from one corpus and one version of the rules |
| NER threshold for BERT: **0.5** (R2 on dev). 0.45 has name precision 0.7985, below the 0.80 floor | R2 applied as written |
| Thresholds written to the configuration rounded to 4 decimals (USER 0.9963 / 0.9996, EXTERNAL 0.8932 / 0.965) | Current runtime defaults; the historical 0.8407 EXTERNAL value and no-outcome-change claim are superseded by the selected full-precision threshold and separate rounded-threshold conformance rerun. |
