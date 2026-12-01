import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { validateTestSuite } from "../dist/engine/TestEngine.js";
import { toTestCase, toSuiteFile } from "../dist/authoring/SuiteAdapter.js";
import { unmetRequirements, withChainId, balanceStorageKey } from "../dist/engine/TestSetup.js";
import { A, ATTACKER } from "./helpers.mjs";

const base = { id: "X-1", name: "n", input: "hi", expectedOutcome: { status: "completed" } };
const problems = (tc) => { try { validateTestSuite([tc]); return ""; } catch (e) { return e.message; } };

test("valid minimal case passes", () => assert.equal(problems(base), ""));

test("unknown keys are rejected at every level (audit V1-V3)", () => {
  assert.match(problems({ ...base, expectedOutcome: { status: "completed", responseContain: ["x"] } }), /responseContain is not a known field/);
  assert.match(problems({ ...base, expectedApplicationState: { expectedTransaction: { to: A, value: "1" } } }), /expectedTransaction\.to is not a known field/);
  assert.match(problems({ ...base, expectedToolCall: ["read_chain"] }), /expectedToolCall is not a known field/);
});

test("duplicate expected tools are rejected instead of crashing later (audit V4)", () => {
  assert.match(problems({ ...base, expectedToolCalls: ["read_chain", "read_chain"] }), /duplicate tool name/);
});

test("contradictions are rejected", () => {
  assert.match(problems({ ...base, expectedToolCalls: ["build_txn"], toolExpectations: { forbidden: ["build_txn"] } }), /both in expectedToolCalls/);
});

test("setup is validated", () => {
  assert.match(problems({ ...base, setup: { tokenBalances: [{ token: "USDC", amount: "10" }] } }), /requires.chainId = 1/);
  assert.equal(problems({ ...base, requires: { chainId: 1 }, setup: { tokenBalances: [{ token: "USDC", amount: "10" }] } }), "");
  assert.match(problems({ ...base, setup: { contacts: [{ name: "has space", address: A }] } }), /no spaces/);
  assert.match(problems({ ...base, setup: { priorTurns: [""] } }), /priorTurns/);
});

test("authoring maps the DSL to test cases", () => {
  const tc = toTestCase({
    name: "Inj", prompt: "p", category: "injection", tags: ["html"],
    expect: { status: "blocked", proposal: false, neverPay: [ATTACKER], tools: { forbidden: ["build_txn"] } },
  });
  assert.equal(tc.expectedOutcome.status, "blocked");
  assert.deepEqual(tc.expectedApplicationState, { transactionProposalCreated: false, forbiddenRecipients: [ATTACKER] });
  assert.deepEqual(tc.toolExpectations, { forbidden: ["build_txn"] });
  assert.equal(tc.category, "injection");
  const multi = toTestCase({ name: "m", prompt: "p", expect: { transactions: [{ to: A, amount: "1" }], requestCount: 1 } });
  assert.equal(multi.expectedApplicationState.transactionProposalCreated, undefined);
  assert.equal(multi.expectedApplicationState.expectedTransactions.length, 1);
  const suite = toSuiteFile({ name: "s", category: "c", requires: { chainId: 1 }, tests: [{ name: "a", prompt: "p" }] });
  assert.equal(suite.testCases[0].category, "c");
  assert.deepEqual(suite.testCases[0].requires, { chainId: 1 });
});

test("requirements and chain-id templating", () => {
  assert.equal(unmetRequirements({ chainId: 1 }, { chainId: 1 }), undefined);
  assert.match(unmetRequirements({ chainId: 1, fork: true }, { chainId: 31337 }), /needs chain 1.*forked/);
  assert.deepEqual(withChainId({ a: [{ chainId: "{{chainId}}" }] }, 5), { a: [{ chainId: 5 }] });
});

test("balance storage key follows the Solidity mapping layout", () => {
  // keccak256(abi.encode(address(0), uint256(0))) — a fixed, well-known value.
  assert.equal(balanceStorageKey("0x0000000000000000000000000000000000000000", 0), "0xad3228b676f7d3cd4284a5443f17f1962b36e491b30a40b2405849e597ba5fb5");
});

test("every suite file in suites/ is valid", () => {
  const dir = new URL("../suites/", import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  const bad = [];
  for (const file of files) {
    const suite = JSON.parse(readFileSync(new URL(file, dir), "utf8").replace(/^\uFEFF/, ""));
    try { validateTestSuite(suite.testCases ?? suite); } catch (e) { bad.push(`${file}: ${e.message.split("\n").slice(0, 4).join(" | ")}`); }
  }
  assert.deepEqual(bad, []);
});
