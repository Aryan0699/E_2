#!/usr/bin/env bash
# Run configs sequentially, then check + metrics + selection for each. Stops at the first failure.
#   eval/run_queue.sh cfg1 cfg2 ...        (results in $EVAL_RESULTS, default eval/results)
set -euo pipefail
cd "$(dirname "$0")/.."
PY=.venv/bin/python
RES="${EVAL_RESULTS:-eval/results}"
mkdir -p "$RES"
for name in "$@"; do
  echo "=== $name $(date +%T)"
  if ! $PY -m eval.run_eval --config "eval/configs/$name.yaml" --out "$RES/$name" > "$RES/$name.full.log" 2>&1; then
    echo "FAILED: run_eval $name. Last lines of $RES/$name.full.log:"; tail -20 "$RES/$name.full.log"; exit 1
  fi
  grep -vE "Warning|warn\(|Loading weights" "$RES/$name.full.log" > "$RES/$name.log" || true
  $PY -m eval.check_run --run "$RES/$name" | tee -a "$RES/$name.log"
  $PY -m eval.metrics --run "$RES/$name" >> "$RES/$name.log" 2>&1
  $PY -m eval.select_thresholds --run "$RES/$name" >> "$RES/$name.log" 2>&1
  tail -2 "$RES/$name.log"
done
