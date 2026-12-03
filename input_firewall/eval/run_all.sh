#!/usr/bin/env bash
# Re-run the whole firewall evaluation and refresh eval/result_final/ (figures, results_summary.json, runs/).
#   eval/run_all.sh          everything (~6-8 h on CPU)
#   eval/run_all.sh final    only the chosen BERT + Horizon configuration (~1.5 h); comparison runs
#                            already in the results folder are kept and labelled with their commit
# Results go to $EVAL_RESULTS (default eval/results). For a clean run use a new, empty folder:
#   EVAL_RESULTS=eval/results_$(date +%m%d) eval/run_all.sh final
# Commit first: the run manifest refuses uncommitted changes (ALLOW_DIRTY=1 overrides, and is recorded).
# Any failing step stops the script. Runs one job at a time (RAM and fair latency). Detached:
#   setsid nohup eval/run_all.sh > eval/run_all.log 2>&1 &
set -euo pipefail
cd "$(dirname "$0")/.."
PY=.venv/bin/python
export EVAL_RESULTS="${EVAL_RESULTS:-eval/results}"
RES="$EVAL_RESULTS"
MODE="${1:-all}"
[ "$MODE" = all ] || [ "$MODE" = final ] || { echo "usage: eval/run_all.sh [all|final]"; exit 2; }
mkdir -p "$RES"

run() {   # run <config> <out> [suites]
  local extra=(); [ -n "${3:-}" ] && extra=(--suites "$3")
  echo "=== $2 $(date +%T)"
  # Full output is kept in <out>.full.log; <out>.log holds it without library warnings.
  if ! $PY -m eval.run_eval --config "eval/configs/$1.yaml" --out "$RES/$2" "${extra[@]}" > "$RES/$2.full.log" 2>&1; then
    echo "FAILED: run_eval $2. Last lines of $RES/$2.full.log:"; tail -20 "$RES/$2.full.log"; exit 1
  fi
  grep -vE "Warning|warn\(|Loading weights|preprocess_example" "$RES/$2.full.log" > "$RES/$2.log" || true  # grep: no lines left is fine
  $PY -m eval.check_run --run "$RES/$2" | tee -a "$RES/$2.log"
  $PY -m eval.metrics --run "$RES/$2" >> "$RES/$2.log" 2>&1
  $PY -m eval.select_thresholds --run "$RES/$2" >> "$RES/$2.log" 2>&1
  tail -1 "$RES/$2.log"
}

# Inputs first: public datasets and every model must match their pinned SHA-256 before hours of runs start.
MODELSET=$([ "$MODE" = final ] && echo final || echo all)
[ -d eval/datasets/public ] || $PY -m eval.corpus.fetch_public
$PY -m eval.corpus.fetch_public --verify
$PY -m eval.fetch_models --set "$MODELSET" --verify || {
  echo "Models missing or changed. Run: $PY -m eval.fetch_models --set $MODELSET"; exit 1; }
$PY -m eval.corpus.build > /dev/null
$PY -m eval.manifest --set "$MODELSET" --out "$RES/run_manifest.json" ${ALLOW_DIRTY:+--allow-dirty}
echo "=== unit tests $(date +%T)"
$PY -m unittest discover -s input_guardrails/tests -t . > "$RES/unit_tests.log" 2>&1 \
  || { echo "FAILED: unit tests"; tail -30 "$RES/unit_tests.log"; exit 1; }
tail -1 "$RES/unit_tests.log"

if [ "$MODE" = all ]; then
  run baseline_spacy     baseline_spacy          # spaCy + Prompt Guard 2 86M
  run inj_protectai      inj_protectai
  run inj_horizon        inj_horizon
  run baseline_spacy     nerfix_spacy     A,B,D
  run ner_bert_small_pii nerfix_bert      A,B,D
  run ner_gliner_pii     nerfix_gliner    A,B,D
  run ner_gliner_pii_l2  nerfix_gliner_l2 A,B,D
fi
run final_bert_horizon final_bert_horizon
echo "=== latency $(date +%T)"
$PY -m eval.bench_latency --config eval/configs/final_bert_horizon.yaml --out "$RES/latency_bench.json" > "$RES/latency_bench.log" 2>&1 \
  || { echo "FAILED: latency benchmark"; tail -20 "$RES/latency_bench.log"; exit 1; }
# Hand-written conformance suite (exact expected verdict / reason / masking per case).
# Known FAIL / WRONG_REASON cases are reported, not fatal; a crash or a missing case is.
echo "=== conformance $(date +%T)"
(cd firewall_tests && ../$PY -I build.py > /dev/null)
$PY firewall_tests/run_cases.py --out "$RES/conformance" > "$RES/conformance.log" 2>&1 \
  || { echo "FAILED: conformance suite"; tail -20 "$RES/conformance.log"; exit 1; }
tail -1 "$RES/conformance.log"
$PY -m eval.compile_final
$PY -m eval.plot_final
echo "=== all done $(date +%T): see eval/result_final/results_summary.json"
