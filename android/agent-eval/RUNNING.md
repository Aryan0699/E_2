# Running the eval suites on the phone, with system monitoring

Every case runs the real phone stack (firewall, injection classifier, live LLM, tools, REVM) and **stops at the
simulation result**: the review is declined, no wallet app opens, nothing is signed. While it runs, a monitor
records latency, RAM, CPU and thermals, so one run gives you both a **failure analysis** and a **system analysis**.

## Run it

```bash
cd android
agent-eval/run-on-device.sh --suite all --detach --stay-awake --label baseline   # whole ported set, in the background
agent-eval/run-on-device.sh --status                                             # progress, ETA, last checkpoint
agent-eval/run-on-device.sh --collect                                            # pull + render (also fine mid-run)
agent-eval/run-on-device.sh --stop                                               # abort; partial results stay collectable
```

Phone: attached over USB, arm64, network, `LLM_API_KEY` in `local.properties`. `--detach` starts the run **on the
phone**, so the terminal is free; keep the phone plugged in (`--stay-awake` stops the screen sleeping while on USB).

Use `agent-eval/run-on-device.sh --source web --suite all` from `source/android/` to run the enabled JSON in
`../../tests/suites/` (the desktop suites) directly. The shared source defaults to Ethereum mainnet for cases without a chain.
For cases that depend on the web fixture accounts, set `EVAL_RPC_MAINNET` or `EVAL_RPC_SEPOLIA` in
`local.properties` to the corresponding device-reachable fixture RPC. Cases that require an unavailable
input path or mandatory tool are recorded as `not-run` with the reason.

| Option | Meaning |
|---|---|
| `--source android` / `web` | Existing Android port (default) or the shared web JSON |
| `--suite smoke` / `a,b` / `all` | Suite file(s) from the selected source |
| `--cases ID,suite/ID` | Only these cases |
| `--repetitions N` | Overrides every case (use 3+ for stable p95 and flakiness) |
| `--label TEXT` | Stored in the run metadata and summaries (e.g. `after-prompt-change`) |
| `--model NAME` | Override the LLM model for this run |
| `--perf-interval MS` | Sampling period, default 1000 (min 200) |
| `--no-perf` | Disable the monitor (no system report) |
| `--no-install` | Skip building/installing the APKs |
| `--detach` / `--stay-awake` | Run in the background on the phone / keep the screen awake while on USB |

Foreground (no `--detach`) works too: it waits, then pulls and renders automatically.
Live view while a run is going: `adb logcat -s E2_PERF E2_EVAL`.

## What you get (`agent-eval/data/`, gitignored)

Per suite, `data/<stamp>-<suite>/`:

| File | For |
|---|---|
| `reports/<stamp>-<suite>.txt` | **Failure analysis**: per case, first stop (firewall / agent / tools / simulation / review), pipeline, tools, checks |
| `summaries/<stamp>-<suite>.json` | Machine-readable verdicts and check pass-rates (feeds `evalCompare`) |
| `reports/<stamp>-<suite>.system.txt` | **System analysis**: latency percentiles, per-module cost, RAM/CPU/thermal, memory trend, findings, failing cases with system context |
| `summaries/<stamp>-<suite>.system.json` | Same numbers, machine-readable |
| `perf/samples.csv` | Raw monitor samples every interval: CPU %, RSS, PSS, Java/native heap, threads, GC count, free RAM, battery temp, thermal |
| `perf/checkpoints.jsonl` | Named marks with a full snapshot: `run:start`, `warmup:*`, `case:start/end`, `rep:start/end`, `turn:start/end`, `run:end` |
| `perf/turns.csv`, `perf/cases.csv`, `perf/modules.csv` | Flat tables (one row per turn / case / module call) for pandas or a spreadsheet |
| `logs/`, `results/runs/` | Per-case logs and sanitised records |

When several suites ran: `data/<stamp>-rollup/rollup.md` (one overview: verdict table per suite, p50/p95, peak RAM,
failures by first stop, slowest prompts, system findings) and `failures.csv` (every failed/error/flaky/inconclusive case
with its first stop, failed checks, tools, latency, tokens, peak PSS, CPU, thermal). `data/<stamp>-live/` keeps the
raw whole-session monitor data and the instrumentation log.

Re-render any pulled run without the phone: `./gradlew :agent-eval:evalReport -Pdirs=agent-eval/data/<run>[,<run2>]`
and `./gradlew :agent-eval:evalRollup -Pdirs=<a>,<b> -Pout=agent-eval/data/rollup`.

## Verdicts

The Android port uses reported status and recorded state. Shared web cases also check the reply text
and total tool calls wherever the suite specifies those assertions. The shared runner validates assertion
fields on load and evaluates tool argument aliases against the recorded Android calls. Chain and balance
assertions use RPC observations. Redaction assertions use the placeholder linked to the tested value
and check the sanitized evidence written to the result record.

| verdict | meaning |
|---|---|
| passed | every check passed |
| deviated | the result was right, but the agent made a wrong tool call (e.g. bad arguments) and corrected it later in the same turn with a successful call of the same tool |
| failed | a check failed (wrong status, missing/forbidden tool, wrong transaction, leak...) — even if a wrong call was also corrected |
| inconclusive | the case could not be tested: setup read-back failed, or an external service (RPC, swap/price/source API) was down (`environment:outage`) |
| flaky | across repetitions, some passed or deviated and some failed |
| error / not-run | the harness failed / the case was skipped |

## How to read the system report

* **Latency (ms)**: n / mean / p50 / p90 / p95 / p99 / max (linear-interpolated percentiles).
  *prompt* = one evaluated turn end to end; rows below it are per module: `llm` (provider round-trip), `firewall:process`
  (regex + PII model), `injection` (ProtectAI ONNX), `tool:<name>`, and, nested inside a tool, `simulator:open`
  (RPC snapshot + engine session, network-bound), `simulator:runStep` (REVM, CPU-bound) and `firewall:reveal`.
  Time not in any module is **agent overhead** (loop, Room, memory store).
* **Module cost**: share of turn time, CPU ms per call, CPU util % (process CPU time / wall time during the call: near
  0 = waiting on the network, near 100 = computing on the phone), and median heap growth per call.
* **Resources**: CPU is the app process, in % **of one core** (it can exceed 100 on a multi-core phone). RSS / PSS /
  Java / native heap in MB (the process includes the ONNX models, REVM, Room and the tools together). Thermal status:
  0 none … 3 severe … 6 shutdown; at 2+ the phone may throttle and latency is inflated.
* **Memory trend**: least-squares slope of PSS / Java / native heap across case-end checkpoints. A steady climb
  (flagged GROWING) is a leak or unbounded-cache candidate.
* **Findings**: slow prompts above p95 and what dominated them, CPU saturation, thermal throttling, low free RAM,
  module failures, GC count, and the monitor's own overhead (the sampler thread's CPU, measured, not assumed).
* **Failing cases with system context**: join the failure report with the system report: did the case that timed out
  also run hot, throttle, or sit at a memory peak?

## Notes on what is measured

* The test runs inside the app's process, so the numbers are the app's real footprint, not a separate harness.
  The firewall and injection models are loaded and warmed before case 1; the cost of loading is the `warmup:*`
  checkpoints (about 340 MB native on the reference phone).
* A module's CPU is process-wide CPU time while the call ran. The turn is sequential, so it is that module plus
  idle background noise; the sampler is ~1 ms per tick.
* Network-bound numbers (LLM, RPC) vary with the provider and connection; compare runs on the same network.
  Use `--repetitions 3` or more before trusting a p95.

## Things that will affect your numbers

* **LLM rate limiting.** The configured provider (free tier) answers HTTP 429 and the agent backs off ~15–37 s per
  retry. The report keeps this apart: back-off is its own module (`llm-backoff`), failed attempts are excluded from the
  `llm` latency percentiles, and the latency table has both *prompt* and *prompt (excl. rate-limit waits)*. In a first
  3-case sample, ~89% of prompt time was back-off. The whole suite's duration is set by the provider's quota, not the phone,
  so check `--status` for an ETA after a few cases and narrow with `--suite` / `--cases` if needed.
* **The first case of a suite includes building the stack** (new database, firewall vault, PII model warm-up), so its window
  shows extra CPU and ~30 MB of PSS growth. Judge memory growth from the trend line, not from case 1.
* **The run restarts the app process** (the test runs inside it). Don't use the app (or test MetaMask in it) during a run.
  Keep the phone on USB power; `--stay-awake` keeps the screen on while plugged in and `--collect`/`--stop` restore it.
* **Monitor overhead** is measured per run in the report's FINDINGS (about 1.6% of one core with the default 1 s interval).
