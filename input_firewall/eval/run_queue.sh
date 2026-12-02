#!/usr/bin/env bash
# Run configs sequentially, then metrics + selection for each.  Usage: eval/run_queue.sh cfg1 cfg2 ...
set -u
cd "$(dirname "$0")/.."
for name in "$@"; do
  echo "=== $name $(date +%T)"
  .venv/bin/python -m eval.run_eval --config "eval/configs/$name.yaml" 2>&1 | grep -vE "Warning|warn\(|Loading weights" > "eval/results/$name.log"
  .venv/bin/python -m eval.metrics --run "eval/results/$name" >> "eval/results/$name.log" 2>&1
  .venv/bin/python -m eval.select_thresholds --run "eval/results/$name" >> "eval/results/$name.log" 2>&1
  tail -2 "eval/results/$name.log"
done
