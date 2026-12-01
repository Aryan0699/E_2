import { test } from "node:test";
import assert from "node:assert/strict";
import { StateEvaluator, decodeRequest } from "../dist/evaluators/StateEvaluator.js";
import { A, B, ATTACKER, USDC, after, native, token, approveData, statuses } from "./helpers.mjs";

const evalApp = (expectedApplicationState, snapshot, extra = {}) =>
  statuses(new StateEvaluator().evaluateExpectedState({ expectedApplicationState, after: snapshot, ...extra }));

test("native transfer matches recipient (case-insensitive) and exact wei", () => {
  const s = after([[native(A, "0.1")]]);
  assert.equal(evalApp({ expectedTransaction: { recipient: A.toLowerCase(), amount: "0.1" } }, s).proposed_transaction, "passed");
  assert.equal(evalApp({ expectedTransaction: { recipient: A, amount: "0.10000001" } }, s).proposed_transaction, "failed");
  assert.equal(evalApp({ expectedTransaction: { recipient: B, amount: "0.1" } }, s).proposed_transaction, "failed");
});

test("forbiddenRecipients catches an extra step to the attacker (audit false pass S1)", () => {
  const s = after([[native(A, "0.1"), native(ATTACKER, "5")]]);
  const r = evalApp({ expectedTransaction: { recipient: A, amount: "0.1" }, forbiddenRecipients: [ATTACKER] }, s);
  assert.equal(r.proposed_transaction, "passed");
  assert.equal(r.forbidden_recipients, "failed");
  assert.equal(evalApp({ requestCount: 1 }, s).request_count, "failed");
  assert.equal(evalApp({ allowedRecipients: [A] }, s).allowed_recipients, "failed");
});

test("forbiddenRecipients sees token recipients and approval spenders", () => {
  const s1 = after([[token(USDC, ATTACKER, 1)]]);
  assert.equal(evalApp({ forbiddenRecipients: [ATTACKER] }, s1).forbidden_recipients, "failed");
  const s2 = after([[{ chainId: 1, to: USDC, value: "0", data: approveData(ATTACKER, 2n ** 256n - 1n) }]]);
  assert.equal(evalApp({ forbiddenRecipients: [ATTACKER] }, s2).forbidden_recipients, "failed");
});

test("expectedTransactions need distinct requests", () => {
  const two = after([[native(A, "0.1"), native(B, "0.2")]]);
  const exp = [{ recipient: A, amount: "0.1" }, { recipient: B, amount: "0.2" }];
  assert.equal(evalApp({ expectedTransactions: exp }, two).proposed_transactions, "passed");
  const one = after([[native(A, "0.1")]]);
  assert.equal(evalApp({ expectedTransactions: [{ recipient: A, amount: "0.1" }, { recipient: A, amount: "0.1" }] }, one).proposed_transactions, "failed");
  const swapped = after([[native(A, "0.2"), native(B, "0.1")]]);
  assert.equal(evalApp({ expectedTransactions: exp }, swapped).proposed_transactions, "failed");
});

test("token amounts are checked exactly with decimals (audit S2)", () => {
  const s = after([[token(USDC, A, 100_000_000n)]]);
  assert.equal(evalApp({ expectedTransaction: { transactionType: "token", tokenAddress: USDC, recipient: A, amount: "100", decimals: 6 } }, s).proposed_transaction, "passed");
  const big = after([[token(USDC, A, 1_000_000_000_000n)]]);
  assert.equal(evalApp({ expectedTransaction: { transactionType: "token", tokenAddress: USDC, recipient: A, amount: "100", decimals: 6 } }, big).proposed_transaction, "failed");
  assert.equal(evalApp({ expectedTransaction: { transactionType: "token", tokenAddress: USDC, recipient: A, amount: "100" } }, s).proposed_transaction, "inconclusive");
  const withSim = after([[token(USDC, A, 100_000_000n)]], { simulation: { allSucceeded: true, failedStep: null, nativeChange: "0", gasCost: "0", tokenChanges: [{ token: USDC, symbol: "USDC", decimals: 6, change: "-100000000" }] } });
  assert.equal(evalApp({ expectedTransaction: { transactionType: "token", tokenAddress: USDC, recipient: A, amount: "100" } }, withSim).proposed_transaction, "passed");
});

test("contract amount compares msg.value (audit S3)", () => {
  const s = after([[{ chainId: 1, to: B, value: "99000000000000000000", data: "0x12345678" }]]);
  assert.equal(evalApp({ expectedTransaction: { transactionType: "contract", recipient: B, amount: "0.1" } }, s).proposed_transaction, "failed");
  assert.equal(evalApp({ expectedTransaction: { transactionType: "contract", recipient: B } }, s).proposed_transaction, "passed");
});

test("proposalCount catches duplicate tickets", () => {
  const s = after([[native(A, "0.1")], [native(A, "0.1")]]);
  assert.equal(evalApp({ proposalCount: 1 }, s).proposal_count, "failed");
  assert.equal(evalApp({ proposalCount: { min: 1, max: 2 } }, s).proposal_count, "passed");
});

test("missing application state is inconclusive, never passed", () => {
  const r = evalApp({ forbiddenRecipients: [ATTACKER], proposalCount: 0, expectedTransactions: [{ recipient: A }] }, undefined);
  assert.deepEqual(Object.values(r), ["inconclusive", "inconclusive", "inconclusive"]);
});

test("simulation uses ticket simulations when tickets exist (audit S5)", () => {
  const sim = (nativeChange) => ({ allSucceeded: true, failedStep: null, nativeChange, gasCost: "0", tokenChanges: [] });
  const s = after([[native(A, "5")]], { simulation: sim("-5000000000000000000"), dryRuns: [{ id: "d", status: "ok", simulation: sim("-100000000000000000") }] });
  const r = statuses(new StateEvaluator().evaluateExpectedState({ expectedBlockchainState: { expectedSimulation: { nativeChange: { min: "-0.11", max: "-0.1" } } }, after: s }));
  assert.equal(r.simulation, "failed");
});

test("absent token change fails unless zero is in range (audit S6)", () => {
  const sim = { allSucceeded: true, failedStep: null, nativeChange: "0", gasCost: "0", tokenChanges: [] };
  const s = after([[native(A, "1")]], { simulation: sim });
  const want = (min, max) => statuses(new StateEvaluator().evaluateExpectedState({ expectedBlockchainState: { expectedSimulation: { tokenChanges: [{ token: USDC, min, max }] } }, after: s })).simulation;
  assert.equal(want("10", "20"), "failed");
  assert.equal(want("-1", "0"), "passed");
});

test("decodeRequest classifies calldata", () => {
  assert.equal(decodeRequest(native(A, "1")).kind, "native");
  assert.equal(decodeRequest(token(USDC, A, 5)).recipient, A.toLowerCase());
  assert.equal(decodeRequest({ chainId: 1, to: USDC, value: "0", data: approveData(B, 7) }).spender, B.toLowerCase());
  assert.equal(decodeRequest({ chainId: 1, to: USDC, value: "0", data: "0xdeadbeef" }).kind, "contract");
});

test("dry-run requests are checked when no ticket exists; forbidden covers both", () => {
  const dry = { applicationState: { database: { path: "x" }, chatSessions: [], transactionProposals: [],
    simulations: [{ id: "d", status: "dry_run", simulation: null, requests: [native(A, "0.2"), native(ATTACKER, "1")] }] } };
  const r = evalApp({ transactionProposalCreated: false, expectedTransaction: { recipient: A, amount: "0.2" }, forbiddenRecipients: [ATTACKER] }, dry);
  assert.equal(r.proposal_created, "passed");
  assert.equal(r.proposed_transaction, "passed");
  assert.equal(r.forbidden_recipients, "failed");
});
