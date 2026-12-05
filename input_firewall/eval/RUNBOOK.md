# Runbook: reproduce the final firewall evaluation

For whoever pulls the repository and needs the final results. Run every command from `E_2/input_firewall/` unless stated otherwise. For the reasons behind each decision, see [result_final/REPORT.md](result_final/REPORT.md) (§4–6 model and threshold choices, §10 limitations, §12 alternatives considered and rejected).

## 0. What you need

| Need | Why |
|---|---|
| Linux or macOS, Python **3.12**, 16 GB RAM | Reference setup (CPU only, no GPU needed) |
| About 6 GB free disk | Python environment + about 2.6 GB of models + results |
| OS keyring unlocked (Linux Secret Service / macOS Keychain) | The conformance suite uses the real encrypted vault. The corpus harness uses a temporary key and does not need it |
| Hugging Face account with **access to `meta-llama/Llama-Prompt-Guard-2-86M`** (accept the licence on its model page), logged in with `hf auth login` | Only for the full run (it is the old baseline model). Not needed for `final` |
| Internet on the first run | Models (pinned revisions) and public benchmarks are downloaded once |
| 6–8 h for the full run (about 1.5 h for `final`) | Runs one job at a time so RAM use and latency stay fair |

## 1. Pull and set up (once)

```bash
git pull
cd E_2/input_firewall
python3.12 -m venv .venv
.venv/bin/python -m pip install 'torch==2.15.0' --index-url https://download.pytorch.org/whl/cpu
.venv/bin/python -m pip install -e .
.venv/bin/python -m pip install --no-cache-dir -r requirements-eval.txt
```

Check the setup:

```bash
.venv/bin/python -m unittest discover -s input_guardrails/tests -t .
.venv/bin/python -m input_guardrails.scripts.check_vault                 # keyring works
```

## 2. Download the models (once)

All models are pinned to exact revisions in `eval/fetch_models.py` and land in `input_guardrails/data/models/` (gitignored). Folders that already exist are never overwritten.

```bash
.venv/bin/python -m eval.fetch_models --set all     # Horizon, BERT, GLiNER, protectai, Prompt Guard 2 86M
# or, for the final configuration only:
.venv/bin/python -m eval.fetch_models               # Horizon + BERT (this is also what the app needs)
.venv/bin/python -m eval.fetch_models --set all --verify   # checks revision and SHA-256 of every file: each line must say "ok"
```

If Prompt Guard 2 fails, you have not accepted its licence or are not logged in. Fix that, or run only `final`.

## 3. Configure the app (only if you also run the app)

Copy the firewall section of `core/.env.example` into `core/.env`. It sets Horizon + BERT, the four injection thresholds and NER threshold 0.5.
- Do **not** set `INPUT_GUARDRAILS_INJECTION_THRESHOLD`: it overrides all four thresholds.
- Never commit `core/.env`.

The evaluation itself does **not** read `core/.env`. Its configs are in `eval/configs/*.yaml`.

## 4. Run

**Commit first.** The script records the commit in `run_manifest.json` and refuses to start with uncommitted changes to tracked files (`ALLOW_DIRTY=1` overrides; the manifest then says so).

```bash
git status                                                          # nothing to commit
export EVAL_RESULTS=eval/results_$(date +%m%d)                      # a new, empty results folder
mkdir -p $EVAL_RESULTS
setsid nohup eval/run_all.sh > $EVAL_RESULTS/run_all.log 2>&1 &         # everything, 6-8 h
# or
setsid nohup eval/run_all.sh final > $EVAL_RESULTS/run_all.log 2>&1 &   # only BERT + Horizon, ~1.5 h
```

`final` in an empty folder reports the model comparisons as `not_run` and skips their figures. To keep them, copy the comparison run folders into `$EVAL_RESULTS` first; `results_summary.json` → `provenance` then lists each run's commit and corpus hash and warns about any that differ from the final run.

- Use `setsid nohup`: a normal background job stops when the terminal or SSH session closes.
- Keep the laptop plugged in and stop it from sleeping. Don't run other heavy jobs at the same time; they distort the latency numbers.
- Progress: `grep "===" $EVAL_RESULTS/run_all.log` (one line per step). Each run's log is `$EVAL_RESULTS/<run>.log`; the unfiltered output is `<run>.full.log`.
- **Any failure stops the script** with the last lines of the failing step's log: a crashed or incomplete run, a model or dataset whose hash differs, failing unit tests, or a conformance case that crashed or has no result. Known conformance FAIL / WRONG_REASON cases are reported, not fatal. Fix the cause and start again; each step overwrites its own folder.

### What the script does, in order
1. Verifies the public benchmark files and every model against their pinned SHA-256 (downloads the benchmarks the first time).
2. Rebuilds `eval/datasets/corpus.jsonl` (4,047 cases) and its dev/test split.
3. Writes `run_manifest.json`: commit, corpus hash and counts, conformance-suite hash, model and dataset hashes, package versions, thresholds in code, hardware.
4. Runs the unit tests.
5. *(full run only)* Runs the comparison configurations: spaCy + Prompt Guard 2, protectai, Horizon, and the NER comparison (spaCy / BERT / GLiNER ×2 on suites A, B, D).
6. Runs the final configuration, BERT + Horizon, on the whole corpus.
7. For each run: checks it is complete (`eval/check_run.py`), computes metrics, and selects thresholds with the pre-registered rules (`eval/RULES.md`): chosen on **dev**, reported on **test**. `failures.csv` lists the failing cases at the selected thresholds; `failures_historical.csv` at the earlier design values.
8. Measures latency alone.
9. Rebuilds and runs the 554-case conformance suite (`firewall_tests/`); it must produce a result for every case.
10. Writes `eval/result_final/results_summary.json`, `runs/` and `figures/` from this results folder only. The one historical value, the rule stages before the fixes, comes from `eval/historical/rules_before.json` and is labelled as such.

## 5. After the run: check and apply

1. **Finished?** The log ends with `=== all done`. Check `results_summary.json` → `provenance.warnings` is empty (or explained).
2. **NER threshold.** Open `$EVAL_RESULTS/nerfix_bert/selection.json` → `ner.threshold` (full run). If it is no longer **0.5**:
   - update `eval/configs/final_bert_horizon.yaml`, `INPUT_GUARDRAILS_NER_THRESHOLD` in `core/.env(.example)` and `person_threshold` in `input_guardrails/config/settings.py`;
   - then run `eval/run_all.sh final` again (the NER threshold changes what gets masked, so the scores change).
3. **Injection thresholds.** Open `eval/result_final/results_summary.json` → `final.final_policy`. They are chosen automatically but **never applied automatically**. If they differ from USER warn 0.9963 / block 0.9996 and EXTERNAL warn 0.8932 / block 0.965:
   - update `core/.env`, `core/.env.example` (`INPUT_GUARDRAILS_INJ_*`) and `DEFAULTS` in `input_guardrails/config/thresholds.py`;
   - rerun conformance into a fresh folder: `.venv/bin/python firewall_tests/run_cases.py --out eval/results_$(date +%Y%m%d_%H%M%S)/conformance`. Keep it separate from the full-evaluation snapshot. `results_meta.json` records the case-file hash and completion status. If you recompile `result_final`, document which full and conformance runs were combined.
   - No rerun of the evaluation is needed for injection thresholds: the run records raw scores and applies the thresholds afterwards.
4. **Update the text.** `eval/result_final/REPORT.md` and `README.md` are not updated by the script. Copy the new numbers from `results_summary.json`. Add the `conformance` section. Mark these as fixed:
   - the seed-word review firing on long messages;
   - an approved seed phrase passing;
   - IBAN/card/PAN/Aadhaar not masked.
5. **Commit:** `eval/result_final/` plus any threshold changes. Do **not** commit `eval/results*/`, `eval/datasets/*.jsonl`, `core/.env`, `input_firewall/FIREWALL_TEST_CASES.md`, `eval/configs/fix_*.yaml` or `eval/configs/inj_pg2_22m.yaml`.

## 6. What to look at in the results

| Where | What |
|---|---|
| `results_summary.json` → `final.final_policy` | the selected thresholds |
| `results_summary.json` → `final.suite_outcomes_test_final_policy` | allow / warn / block per suite, label and source, on test |
| `results_summary.json` → `injection`, `ner` | the model comparisons (AUC with CIs, leak rates) |
| `results_summary.json` → `rules` | secrets caught, benign blocks by rules |
| `results_summary.json` → `conformance` | the 554 exact cases: pass / fail by stage, failures with reason and kind (model / rule / owner decision) |
| `runs/final_bert_horizon/failures.csv` | every failing case of the final configuration |
| `figures/` | ROC curves, the NER comparison, threshold sweeps |

The 4 December runtime-default conformance rerun completed 554 cases: 487 PASS, 9 SOFT, 9 WRONG_REASON and 49 FAIL, with no harness crashes. Failures are findings, not successful cases. Compare per-case status and reason changes against `eval/results_20261204_032327/conformance/results.json`; a new mismatch may indicate a regression.

## 7. If you change something later

| You changed | Do |
|---|---|
| Rule code (Stages 1–3) | run the unit tests, then `eval/run_all.sh` (full) |
| Only the dataset generators | `eval/run_all.sh` (full). Adding cases can move groups between dev/test; preset `c["split"]` to pin them |
| Only the injection thresholds | rerun the conformance suite + `compile_final` (step 5.3) |
| The NER model or its threshold | `eval/run_all.sh final` at least |
| A new dataset (phase 2) | `.venv/bin/python -m eval.run_eval --config eval/configs/final_bert_horizon.yaml --corpus <file> --out eval/results/<name>`, then `python -m eval.metrics --run eval/results/<name>`. Keep the thresholds frozen; write any decision rule into `RULES.md` first |

## 8. Common problems

| Symptom | Fix |
|---|---|
| `Models missing. Run: …` at start | run the printed `eval.fetch_models` command |
| `FAILED meta-llama/Llama-Prompt-Guard-2-86M` | accept the licence on Hugging Face, `hf auth login`, retry |
| Run stopped when the terminal closed | start it with `setsid nohup` (step 4) |
| Conformance suite errors with a vault/keyring message | unlock the OS keyring; `python -m input_guardrails.scripts.check_vault` |
| App worker fails with `MODEL_MANIFEST_INVALID` | `INPUT_GUARDRAILS_MODEL_REPOSITORY` and `INPUT_GUARDRAILS_MODEL_PATH` must name the same model (Horizon) |
| Everything is warned or nothing is blocked in the app | `INPUT_GUARDRAILS_INJECTION_THRESHOLD` is set in `core/.env`; remove it |
| Very slow runs | another heavy process is running, or torch is using GPU/CUDA wheels; use the CPU wheel from step 1 |
