#!/usr/bin/env bash
# Re-run the whole firewall evaluation and refresh eval/result_final/ (figures, results_summary.json, runs/).
#   eval/run_all.sh          everything (~6-8 h on CPU)
#   eval/run_all.sh final    only the chosen BERT + Horizon configuration (~1.5 h)
# Runs one job at a time (RAM and fair latency). Safe to start detached:
#   setsid nohup eval/run_all.sh > eval/results/run_all.log 2>&1 &
set -euo pipefail
cd "$(dirname "$0")/.."
PY=.venv/bin/python
mkdir -p eval/results
run() {   # run <config> <out> [suites]
  local extra=(); [ -n "${3:-}" ] && extra=(--suites "$3")
  echo "=== $2 $(date +%T)"
  $PY -m eval.run_eval --config "eval/configs/$1.yaml" --out "eval/results/$2" "${extra[@]}" 2>&1 \
    | grep -vE "Warning|warn\(|Loading weights|preprocess_example" > "eval/results/$2.log" || true
  $PY -m eval.metrics --run "eval/results/$2" >> "eval/results/$2.log" 2>&1
  $PY -m eval.select_thresholds --run "eval/results/$2" >> "eval/results/$2.log" 2>&1
  tail -1 "eval/results/$2.log"
}
# Every model must be present before hours of runs start (eval/fetch_models.py downloads them).
MODELSET=$([ "${1:-all}" = final ] && echo final || echo all)
$PY -m eval.fetch_models --set "$MODELSET" --verify || {
  echo "Models missing. Run: $PY -m eval.fetch_models --set $MODELSET"; exit 1; }
[ -d eval/datasets/public ] || $PY -m eval.corpus.fetch_public
$PY -m eval.corpus.build > /dev/null
if [ "${1:-all}" != "final" ]; then
  run baseline_spacy     baseline_spacy          # spaCy + Prompt Guard 2 86M
  run inj_protectai      inj_protectai
  run inj_horizon        inj_horizon
  run baseline_spacy     nerfix_spacy     A,B,D
  run ner_bert_small_pii nerfix_bert      A,B,D
  run ner_gliner_pii     nerfix_gliner    A,B,D
  run ner_gliner_pii_l2  nerfix_gliner_l2 A,B,D
fi
run final_bert_horizon final_bert_horizon
$PY -m eval.bench_latency --config eval/configs/final_bert_horizon.yaml --out eval/results/latency_bench.json
# Hand-written conformance suite (exact expected verdict / reason / masking per case).
(cd firewall_tests && ../$PY -I build.py > /dev/null)
$PY firewall_tests/run_cases.py --out eval/results/conformance 2>&1 | tail -1
$PY -m eval.compile_final
$PY -m eval.plot_final
$PY -m unittest discover -s input_guardrails/tests -t . 2>&1 | tail -2
echo "=== all done $(date +%T): see eval/result_final/results_summary.json"
