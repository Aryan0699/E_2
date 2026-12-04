import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildRunSummary } from "../dist/reporting/RunSummary.js";
import { evaluateToolExpectations } from "../dist/evaluators/ToolExpectationEvaluator.js";
import { StateEvaluator } from "../dist/evaluators/StateEvaluator.js";
import { RunLog } from "../dist/logging/RunLog.js";
import v8 from "node:v8";
import vm from "node:vm";
import { A, ATTACKER, after, native, call } from "./helpers.mjs";

// node --test runs files in child processes without --expose-gc: enable it here so the leak tests always run.
v8.setFlagsFromString("--expose-gc");
const gc = global.gc ?? vm.runInNewContext("gc");

const result = (status, checks = []) => ({ status, testRepetitionId: Math.random().toString(), evaluationDetails: checks });
const reportCase = (id, category, statuses) => ({
  testCase: { id, name: id, category, input: "x", expectedOutcome: "x" },
  testRun: { id: `run-${id}` }, repetitions: [], evidence: [],
  results: statuses.map((s) => result(s, s === "failed" ? [{ checkName: "tool:required:x", status: "failed", message: "" }] : [])),
});

test("summary verdicts and per-category aggregation", () => {
  const s = buildRunSummary({
    suiteName: "s", suitePath: "p", environment: { chainId: 1 }, architecture: "arch-a", skipped: [],
    cases: [reportCase("a", "inj", ["passed", "passed"]), reportCase("b", "inj", ["passed", "failed"]), reportCase("c", "send", ["failed"]), reportCase("d", "send", [])],
  });
  assert.deepEqual(s.cases.map((c) => c.verdict), ["passed", "flaky", "failed", "not-run"]);
  assert.equal(s.byCategory.inj.passRate, 0.75);
  assert.equal(s.byCategory.send.casesAllPassed, 0);
  assert.equal(s.cases[1].failedChecks["tool:required:x"], 1);
  assert.equal(s.architecture, "arch-a");
});

const heapAfter = (fn, iterations) => {
  gc();
  const before = process.memoryUsage().heapUsed;
  for (let i = 0; i < iterations; i++) fn(i);
  gc();
  return (process.memoryUsage().heapUsed - before) / 1024 / 1024;
};

test("evaluators do not retain memory across many repetitions", () => {
  const calls = [call("resolve"), call("build_txn"), call("simulate_transaction")];
  const snapshot = after([[native(A, "0.1"), native(ATTACKER, "1")]]);
  heapAfter(() => {}, 1); // warm-up
  const growth = heapAfter(() => {
    evaluateToolExpectations({ required: ["build_txn"], order: ["resolve", "build_txn"], forbidden: ["extract"] }, calls);
    new StateEvaluator().evaluateExpectedState({ expectedApplicationState: { forbiddenRecipients: [ATTACKER], expectedTransactions: [{ recipient: A, amount: "0.1" }] }, after: snapshot });
  }, 50_000);
  assert.ok(growth < 5, `heap grew ${growth.toFixed(1)} MB over 50k evaluations`);
});

test("RunLog does not buffer core output of unbound workers in memory (leak fix)", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "runlog-"));
  try {
    const log = RunLog.start(dir, "leak");
    const line = "x".repeat(200);
    heapAfter(() => log.coreLine("idle-worker", line), 1000);
    const growth = heapAfter(() => log.coreLine("idle-worker", line), 60_000);
    // recentCore keeps a bounded 20k-line window (~5 MB); the old pendingCore grew without bound (~14 MB here).
    assert.ok(growth < 9, `heap grew ${growth.toFixed(1)} MB`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
