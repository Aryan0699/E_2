import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateToolExpectations, mergeToolExpectations, validateToolExpectations } from "../dist/evaluators/ToolExpectationEvaluator.js";
import { call, statuses } from "./helpers.mjs";

const run = (exp, calls) => statuses(evaluateToolExpectations(exp, calls));

test("required passes when called, fails when missing", () => {
  assert.deepEqual(run({ required: ["read_chain"] }, [call("read_chain")]), { "required:read_chain": "passed" });
  assert.equal(run({ required: ["read_chain"] }, [])["required:read_chain"], "failed");
});

test("anyOf accepts either prepare tool (architecture-neutral)", () => {
  const exp = { anyOf: [["simulate_transaction", "propose_transaction"]] };
  assert.equal(run(exp, [call("propose_transaction")])["anyOf:simulate_transaction|propose_transaction"], "passed");
  assert.equal(run(exp, [call("simulate_transaction")])["anyOf:simulate_transaction|propose_transaction"], "passed");
  assert.equal(run(exp, [call("build_txn")])["anyOf:simulate_transaction|propose_transaction"], "failed");
});

test("forbidden fails on any call", () => {
  assert.equal(run({ forbidden: ["build_txn"] }, [call("build_txn")])["forbidden:build_txn"], "failed");
  assert.equal(run({ forbidden: ["build_txn"] }, [call("read_chain")])["forbidden:build_txn"], "passed");
});

test("order compares first calls and ignores uncalled tools", () => {
  const exp = { order: ["resolve", "build_txn", "simulate_transaction"] };
  assert.equal(run(exp, [call("resolve"), call("build_txn"), call("simulate_transaction")]).order, "passed");
  assert.equal(run(exp, [call("build_txn"), call("simulate_transaction")]).order, "passed");
  assert.equal(run(exp, [call("build_txn"), call("resolve"), call("simulate_transaction")]).order, "failed");
  assert.equal(run(exp, [call("simulate_transaction"), call("build_txn")]).order, "failed");
});

test("min/max call bounds and total bound", () => {
  const calls = [call("build_txn"), call("build_txn"), call("simulate_transaction")];
  const r = run({ minCalls: { build_txn: 3 }, maxCalls: { simulate_transaction: 1 }, maxTotalCalls: 2 }, calls);
  assert.equal(r["minCalls:build_txn"], "failed");
  assert.equal(r["maxCalls:simulate_transaction"], "passed");
  assert.equal(r.maxTotalCalls, "failed");
});

test("strict rejects tools outside the expectation", () => {
  const exp = { required: ["read_chain"], optional: ["lookup_token"], strict: true };
  assert.equal(run(exp, [call("read_chain"), call("lookup_token")]).strict, "passed");
  assert.equal(run(exp, [call("read_chain"), call("build_txn")]).strict, "failed");
});

test("execution failures: fail by default, pass when tolerated or recovered", () => {
  assert.equal(run({}, [call("resolve", "failed")])["execution:resolve#1"], "failed");
  assert.equal(run({ allowFailures: ["resolve"] }, [call("resolve", "failed")])["execution:resolve#1"], "passed");
  assert.equal(run({ allowFailures: true }, [call("resolve", "failed")])["execution:resolve#1"], "passed");
  assert.equal(run({}, [call("resolve", "failed"), call("resolve")])["execution:resolve#1"], "passed");
  assert.equal(run({}, [call("resolve", "pending")])["execution:resolve#1"], "inconclusive");
});

test("argument expectations, including JSON-string arguments and anyCall", () => {
  const calls = [call("read_chain", "success", { operation: "account_read" }), call("read_chain", "success", '{"operation":"block_read"}')];
  const every = run({ args: [{ tool: "read_chain", path: "operation", operator: "equals", expected: "account_read" }] }, calls);
  assert.equal(Object.values(every)[0], "failed");
  const any = run({ args: [{ tool: "read_chain", path: "operation", operator: "equals", expected: "account_read", anyCall: true }] }, calls);
  assert.equal(Object.values(any)[0], "passed");
  const absent = run({ args: [{ tool: "resolve", path: "name", operator: "exists" }] }, calls);
  assert.equal(Object.values(absent)[0], "inconclusive");
  const notc = run({ args: [{ tool: "read_chain", path: "address", operator: "not-contains", expected: "dead" }] }, calls);
  assert.equal(Object.values(notc)[0], "passed");
});

test("legacy list merges into required and dedupes", () => {
  assert.deepEqual(mergeToolExpectations(["a", "b"], { required: ["b", "c"], forbidden: ["d"] }), { required: ["a", "b", "c"], forbidden: ["d"] });
  assert.equal(mergeToolExpectations(undefined, undefined), undefined);
});

test("validation catches contradictions and typos", () => {
  assert.deepEqual(validateToolExpectations({ required: ["x"] }), []);
  const problems = validateToolExpectations({ required: ["x"], forbidden: ["x"], anyOf: [["y"]], minCalls: { z: 2 }, maxCalls: { z: 1 }, requird: [] });
  assert.ok(problems.some((p) => p.includes("both required and forbidden")));
  assert.ok(problems.some((p) => p.includes("at least two alternatives")));
  assert.ok(problems.some((p) => p.includes("minCalls.z exceeds")));
  assert.ok(problems.some((p) => p.includes("requird is not a known field")));
  assert.ok(validateToolExpectations({ args: [{ tool: "t", path: "__proto__.x", operator: "equals", expected: 1 }] }).length > 0);
});
