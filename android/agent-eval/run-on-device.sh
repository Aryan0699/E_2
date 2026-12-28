#!/usr/bin/env bash
# Runs desktop-format eval suites on the attached phone while monitoring the system overhead
# (latency percentiles, RAM, CPU, thermals, per-module cost), then pulls and renders the reports.
#
#   agent-eval/run-on-device.sh [--source android|web|phone] [--suite smoke|a,b|all] [--cases ID1,suite/ID2] [--repetitions N] [--label TEXT]
#                               [--model NAME] [--chain-id 11155111] [--perf-interval MS] [--no-perf]
#                               [--no-install] [--serial SERIAL] [--detach] [--stay-awake]
#   agent-eval/run-on-device.sh --status     progress of a detached run (cases done, ETA, last checkpoint)
#   agent-eval/run-on-device.sh --collect    pull whatever has been produced so far and render every report
#   agent-eval/run-on-device.sh --stop       stop the run on the phone (partial results stay collectable)
#
# --detach starts the run ON THE PHONE and returns at once: no need to keep the terminal (or the USB cable's
# host session) busy. Use --status to look in and --collect when it is done (or any time, for partial results).
# --source web runs ../../tests/suites/*.json (the desktop suites). --source phone runs the phone suites under androidTest/assets/phone-eval-suites/
# (laptop + port cases with assertions derived from the phone client; see agent-eval/PHONE_SUITES.md).
# The default runs the Android port under androidTest/assets/eval-suites/.
# The phone needs: arm64, network, LLM_API_KEY in local.properties. Every case stops at the simulation result,
# so no wallet app is opened and nothing is signed.
#
# Results land in agent-eval/data/<stamp>-<suite>/ (gitignored) per suite: logs/, results/runs/, reports/
# (<..>.txt failures, <..>.system.txt system overhead), summaries/, perf/ (samples.csv, checkpoints.jsonl, *.csv),
# plus agent-eval/data/<stamp>-rollup/ (rollup.md, failures.csv) when several suites ran.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/.." && pwd)"
data="$here/data"
state="$data/.detached-run.env"
suite=smoke suite_source=android cases="" repetitions="" label="" model="" chain="" install=1 serial="${ANDROID_SERIAL:-}"
perf=1 perf_interval="" detach=0 stay_awake=0 mode=run

while [[ $# -gt 0 ]]; do
  case "$1" in
    --source) suite_source="$2"; shift 2 ;;
    --suite) suite="$2"; shift 2 ;;
    --cases) cases="$2"; shift 2 ;;
    --repetitions) repetitions="$2"; shift 2 ;;
    --label) label="$2"; shift 2 ;;
    --model) model="$2"; shift 2 ;;
    --chain-id) chain="$2"; shift 2 ;;
    --perf-interval) perf_interval="$2"; shift 2 ;;
    --no-perf) perf=0; shift ;;
    --no-install) install=0; shift ;;
    --serial) serial="$2"; shift 2 ;;
    --detach) detach=1; shift ;;
    --stay-awake) stay_awake=1; shift ;;
    --status) mode=status; shift ;;
    --collect) mode=collect; shift ;;
    --stop) mode=stop; shift ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done

adb=(adb)
[[ -n "$serial" ]] && adb+=(-s "$serial")
app=com.ethereumagent.agent.testclient
runner="$app.test/androidx.test.runner.AndroidJUnitRunner"
base="/sdcard/Android/data/$app/files/e2-eval"
live_base="/sdcard/Android/data/$app/files/e2-eval-live"
remote_script=/data/local/tmp/e2-eval-run.sh
remote_log=/data/local/tmp/e2-eval-instrument.log

# adb propagates the remote exit status: a folder that does not exist yet is "empty", not an error.
listing() { { "${adb[@]}" shell "ls -1 $base 2>/dev/null" || true; } | tr -d '\r' | sort; }
latest_live() { { "${adb[@]}" shell "ls -1d $live_base/* 2>/dev/null" || true; } | tr -d '\r' | sort | tail -1; }
running() { [[ -n "$("${adb[@]}" shell "pidof $app" 2>/dev/null | tr -d '\r')" ]]; }

pull_and_report() {   # $1 = file holding the dirs that existed before the run
  local before_file="$1" before remotes=() locals=() remote stamp_dir live
  before="$(cat "$before_file" 2>/dev/null || true)"
  mapfile -t remotes < <(comm -13 <(echo "$before") <(listing) | sed '/^$/d' | sed "s|^|$base/|")
  if [[ ${#remotes[@]} -eq 0 ]]; then
    echo "the run wrote no output yet (is LLM_API_KEY set? see: adb logcat -s E2_EVAL E2_PERF)" >&2
    return 1
  fi
  mkdir -p "$data"
  for remote in "${remotes[@]}"; do
    "${adb[@]}" pull "$remote" "$data/" >/dev/null
    locals+=("$data/$(basename "$remote")")
    echo "pulled ${locals[-1]}"
  done
  live="$(latest_live)"
  if [[ -n "$live" ]]; then
    stamp_dir="$data/$(basename "$live")-live"
    rm -rf "$stamp_dir"; mkdir -p "$stamp_dir"
    "${adb[@]}" pull "$live/." "$stamp_dir/" >/dev/null 2>&1 || true   # whole-session samples, checkpoints, progress
    "${adb[@]}" pull "$remote_log" "$stamp_dir/instrument.log" >/dev/null 2>&1 || true
    echo "pulled $stamp_dir (raw monitor data for the whole session)"
  fi
  local joined; joined="$(IFS=,; echo "${locals[*]}")"
  (cd "$root" && ./gradlew -q :agent-eval:evalReport -Pdirs="$joined")
  if [[ ${#locals[@]} -gt 1 ]]; then
    local out="$data/$(basename "${locals[0]}" | cut -d- -f1-2)-rollup"
    (cd "$root" && ./gradlew -q :agent-eval:evalRollup -Pdirs="$joined" -Pout="$out")
    echo; echo "ROLL-UP  $out/rollup.md   (failures: $out/failures.csv)"
  fi
}

case "$mode" in
status)
  if running; then echo "instrumentation: RUNNING on the phone"; else echo "instrumentation: not running (finished, stopped or never started)"; fi
  live="$(latest_live)"
  if [[ -n "$live" ]]; then
    phone_now="$("${adb[@]}" shell "date +%s" 2>/dev/null | tr -d '\r')"
    "${adb[@]}" shell "cat $live/progress.json 2>/dev/null" | tr -d '\r' | PHONE_NOW="$phone_now" python3 -c '
import json,sys,os,time
try: p=json.load(sys.stdin)
except Exception: print("no progress file yet"); sys.exit()
now=float(os.environ.get("PHONE_NOW") or time.time())*1000; el=(now-p["startedAtMs"])/1000; done=p["casesDone"]; plan=p["plannedCases"]
eta=(el/done*(plan-done)) if done else None
print("state     %s  suite=%s"%(p["state"],p["suite"]))
print("progress  %d/%d cases  (%.0f%%)"%(done,plan,100.0*done/plan if plan else 0))
print("elapsed   %.0f min%s"%(el/60,"  ·  ETA ~%.0f min"%(eta/60) if eta else ""))
print("verdicts  %s"%p.get("verdicts"))
print("current   %s"%(p.get("current") or "-")); print("last mark %s"%p.get("last"))
print("monitor   %d samples; last update %.0f s ago"%(p.get("samples",0),(now-p["updatedAtMs"])/1000))'
  else echo "no live monitor data on the phone"; fi
  echo "--- instrumentation log (tail) ---"
  "${adb[@]}" shell "tail -n 6 $remote_log 2>/dev/null" | tr -d '\r' || true
  ;;

stop)
  "${adb[@]}" shell "am force-stop $app" || true
  "${adb[@]}" shell "svc power stayon false" >/dev/null 2>&1 || true
  echo "stopped. Partial results are on the phone: run --collect to pull and render them."
  ;;

collect)
  [[ -f "$state" ]] && source "$state"
  running && echo "note: the run is still in progress; collecting what exists so far (re-run --collect when it finishes)"
  pull_and_report "${BEFORE_FILE:-/dev/null}"
  running || "${adb[@]}" shell "svc power stayon false" >/dev/null 2>&1 || true
  ;;

run)
  case "$suite_source" in
    android) suite_dir="$root/agent-test-client/src/androidTest/assets/eval-suites" ;;
    web) suite_dir="$root/../../tests/suites" ;;
    phone) suite_dir="$root/agent-test-client/src/androidTest/assets/phone-eval-suites" ;;
    *) echo "invalid suite source: $suite_source (expected android, web or phone)" >&2; exit 2 ;;
  esac
  if [[ "$suite" != all ]]; then
    IFS=, read -r -a selected_suites <<< "$suite"
    for s in "${selected_suites[@]}"; do
      s="${s#"${s%%[![:space:]]*}"}"
      s="${s%"${s##*[![:space:]]}"}"
      s="${s%.json}"
      [[ -f "$suite_dir/$s.json" ]] || { echo "no suite $s.json in $suite_dir" >&2; exit 2; }
    done
  fi
  if [[ $install -eq 1 ]]; then
    (cd "$root" && ./gradlew :agent-test-client:installDebug :agent-test-client:installDebugAndroidTest)
  fi

  args=(-e class "$app.eval.EvalSuiteTest" -e suite "$suite" -e suiteSource "$suite_source")
  [[ -n "$cases" ]] && args+=(-e cases "$cases")
  [[ -n "$repetitions" ]] && args+=(-e repetitions "$repetitions")
  [[ -n "$label" ]] && args+=(-e label "$label")
  [[ -n "$model" ]] && args+=(-e model "$model")
  [[ -n "$chain" ]] && args+=(-e chainId "$chain")
  [[ $perf -eq 0 ]] && args+=(-e perf 0)
  [[ -n "$perf_interval" ]] && args+=(-e perfIntervalMs "$perf_interval")

  mkdir -p "$data"
  before_file="$data/.before-$(date +%Y%m%d-%H%M%S).txt"
  listing > "$before_file"
  if [[ $stay_awake -eq 1 ]]; then
    "${adb[@]}" shell "svc power stayon usb" >/dev/null 2>&1 || true
    "${adb[@]}" shell "input keyevent KEYCODE_WAKEUP" >/dev/null 2>&1 || true
  fi
  device="$("${adb[@]}" shell getprop ro.product.model | tr -d '\r')"

  if [[ $detach -eq 1 ]]; then
    tmp="$(mktemp)"
    { printf 'am instrument -w -r'; printf ' %q' "${args[@]}" "$runner"; printf ' > %s 2>&1\necho "EXIT=$?" >> %s\n' "$remote_log" "$remote_log"; } > "$tmp"
    "${adb[@]}" push "$tmp" "$remote_script" >/dev/null; rm -f "$tmp"
    "${adb[@]}" shell "rm -f $remote_log; if command -v setsid >/dev/null 2>&1; then setsid nohup sh $remote_script >/dev/null 2>&1 </dev/null & else nohup sh $remote_script >/dev/null 2>&1 </dev/null & fi"
    printf 'BEFORE_FILE=%q\nSUITE=%q\nSTARTED=%q\n' "$before_file" "$suite" "$(date -Is)" > "$state"
    sleep 6
    if running; then echo "started suite '$suite' on $device (detached). It keeps running without this terminal."
    else echo "WARNING: the app process is not running yet; check: $0 --status" >&2; fi
    echo "  status   : $0 --status"
    echo "  live log : adb logcat -s E2_PERF E2_EVAL"
    echo "  collect  : $0 --collect      (pulls results, renders reports; safe to run while it is still going)"
    echo "  stop     : $0 --stop"
    exit 0
  fi

  echo "running suite $suite on $device …"
  # am instrument exits 0 even when tests fail; the verdicts are in the report.
  "${adb[@]}" logcat -c || true
  log="$(mktemp)"; trap 'rm -f "$log"' EXIT
  "${adb[@]}" shell am instrument -w -r "${args[@]}" "$runner" | tee "$log" | grep -E "INSTRUMENTATION_STATUS: (test|stack)=|INSTRUMENTATION_STATUS_CODE|OK \(|FAILURES|Tests run" || true
  printf 'BEFORE_FILE=%q\nSUITE=%q\nSTARTED=%q\n' "$before_file" "$suite" "$(date -Is)" > "$state"
  pull_and_report "$before_file"
  [[ $stay_awake -eq 1 ]] && "${adb[@]}" shell "svc power stayon false" >/dev/null 2>&1 || true
  ;;
esac
