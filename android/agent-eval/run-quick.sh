#!/usr/bin/env bash
# Runs the small high-coverage corpus (agent-eval/corpora/quick.txt) on the phone, with the same system monitoring and
# reports as run-on-device.sh. It is a thin wrapper: it only turns the corpus into --cases and calls run-on-device.sh.
#
#   agent-eval/run-quick.sh [--size N] [--foreground] [--force] [run-on-device.sh options...]
#   agent-eval/run-quick.sh --status | --collect | --stop      (same as run-on-device.sh)
#
#   --size N        only the first N cases of the ordered corpus (it is sorted best-coverage-first; default: all of it)
#   --foreground    wait for the run and render the reports here (default: detached on the phone, terminal free)
#   --force         start even if an instrumentation run is already going (it WILL kill that run: same app process)
#   --repetitions/--label/--model/--perf-interval/--no-install/--serial/--no-perf/--chain-id: passed through
#
# The corpus is regenerated from the suites by:  python3 agent-eval/corpora/select-corpus.py [--size N | --target 0.95]
# Coverage report: agent-eval/corpora/quick.report.md
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
corpus="$here/corpora/quick.txt"
size=0 detach=1 force=0 label=quick serial="${ANDROID_SERIAL:-}" pass=()

case "${1:-}" in --status|--collect|--stop) exec "$here/run-on-device.sh" "$@" ;; esac
while [[ $# -gt 0 ]]; do
  case "$1" in
    --size) size="$2"; shift 2 ;;
    --foreground) detach=0; shift ;;
    --force) force=1; shift ;;
    --label) label="$2"; shift 2 ;;
    --serial) serial="$2"; pass+=(--serial "$2"); shift 2 ;;
    --suite|--cases) echo "$1 is chosen by the corpus; use run-on-device.sh for custom selections" >&2; exit 2 ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) pass+=("$1"); shift ;;
  esac
done

[[ -f "$corpus" ]] || { echo "missing $corpus; generate it: python3 $here/corpora/select-corpus.py" >&2; exit 2; }
mapfile -t ids < <(grep -vE '^\s*(#|$)' "$corpus")
[[ $size -gt 0 && $size -lt ${#ids[@]} ]] && ids=("${ids[@]:0:$size}")
cases="$(IFS=,; echo "${ids[*]}")"
suites="$(printf '%s\n' "${ids[@]}" | cut -d/ -f1 | sort -u | paste -sd, -)"

adb=(adb); [[ -n "$serial" ]] && adb+=(-s "$serial")
if [[ $force -eq 0 && -n "$("${adb[@]}" shell "pidof com.ethereumagent.agent.testclient" 2>/dev/null | tr -d '\r')" ]]; then
  echo "an eval run is already going on the phone (same app process); starting another would kill it." >&2
  echo "  wait for it ($here/run-on-device.sh --status), stop it (--stop), or pass --force." >&2
  exit 3
fi

echo "quick corpus: ${#ids[@]} cases from $(echo "$suites" | tr ',' '\n' | wc -l) suites  (label: $label)"
opts=(--suite "$suites" --cases "$cases" --label "$label" "${pass[@]}")
[[ $detach -eq 1 ]] && opts+=(--detach --stay-awake)
exec "$here/run-on-device.sh" "${opts[@]}"
