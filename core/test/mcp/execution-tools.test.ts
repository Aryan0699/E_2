import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { closeDatabase, initDatabase } from "../../src/db/index.js";
import { tools } from "../../src/mcp/registry.js";
import {
  configureSimulateTransactionRuntime,
  createSimulateTransactionRuntime,
  resetSimulateTransactionRuntimeForTests,
} from "../../src/mcp/mcp_tools/simulate_transaction.js";
import { createOrchestrator } from "../../src/orchestrator/index.js";
import { HOST_META_KEY } from "../../src/mcp/host_context.js";
import { recordPreparedRun } from "../../src/execution/index.js";
import { executionTicketStore } from "../../src/repositories/execution-tickets/index.js";
import { StaticKeyProvider, testConfig, testLogger } from "../helpers.js";
import { CONTEXT, Harness, RESOLVED, SECRET_ACCOUNT, SECRET_AMOUNT } from "../unit/orchestrator/fakes.js";

const MODEL_ARGS = {
  chainId: 31337,
  account: { type: "eoa", address: SECRET_ACCOUNT },
  steps: [1, 2, 3].map((n) => ({ kind: "native_transfer", to: `<Resolved${n}>`, value: SECRET_AMOUNT })),
};
const TTL = 60_000;

let dir: string;

before(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-exec-db-")));
  const config = testConfig({ APP_DB_PATH: path.join(dir, "app.db") });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
});

after(() => {
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  resetSimulateTransactionRuntimeForTests();
});

function tool(name: string) {
  const found = tools.find((candidate) => candidate.name === name);
  assert.ok(found, name);
  return found;
}

function payload(result: CallToolResult): Record<string, any> {
  const first = result.content[0];
  assert.ok(first && first.type === "text");
  return JSON.parse(first.text) as Record<string, any>;
}

const send = { _meta: { [HOST_META_KEY]: {
  userId: CONTEXT.userId, chatSessionId: CONTEXT.sessionId, turnId: "test-turn",
  walletAddress: SECRET_ACCOUNT, walletChainId: 31337, transactionMode: "send",
} } };

function configureSend(id: string, harness: Harness, override: Partial<Parameters<typeof configureSimulateTransactionRuntime>[0]> = {}) {
  const orchestrator = createOrchestrator({ ...harness.dependencies(), newRunId: () => id });
  configureSimulateTransactionRuntime({
    ...createSimulateTransactionRuntime({
      getContext: () => CONTEXT,
      newRequestId: () => "req-1",
      orchestrator: { prepare: (intent, context) => orchestrator.prepare(intent, context, { dropFailedSteps: false }) },
      record: (input) => recordPreparedRun({ ...input, ttlMs: TTL }),
    }),
    ...override,
  });
}

test("a failed step in a send batch makes no ticket and never opens a second fork", async () => {
  const harness = new Harness();
  const runStep = harness.runStep;
  harness.runStep = async (n) => {
    const report = await runStep(n);
    return n === 2 ? { ...report, outcome: { allSucceeded: false, failedStep: 2 },
      steps: report.steps.map((step) => step.index === 2 ? { ...step, status: "reverted", reasonCode: "recipient_refused" } : step),
    } : report;
  };
  configureSend("batch-failed", harness);
  const result = payload(await tool("simulate_transaction").run(MODEL_ARGS, send));
  assert.equal(result["status"], "simulation_failed");
  assert.equal(result["failedStep"], 2);
  assert.equal(result["simulation"].steps[1].reasonCode, "recipient_refused");
  assert.equal(executionTicketStore.get("batch-failed", Date.now()), undefined);
  assert.equal(harness.openedWith.length, 1);
});

test("cancelling during simulation leaves no wallet ticket", async () => {
  const controller = new AbortController();
  const harness = new Harness();
  const runStep = harness.runStep;
  harness.runStep = async (index) => {
    const report = await runStep(index);
    controller.abort();
    return report;
  };
  configureSend("cancelled-send", harness, { record: () => assert.fail("ticket saved after cancellation") });
  const result = payload(await tool("simulate_transaction").run(MODEL_ARGS, { ...send, signal: controller.signal }));
  assert.equal(result["error"].code, "CANCELLED");
  assert.equal(executionTicketStore.get("cancelled-send", Date.now()), undefined);
});

test("a passing send returns no ticket ID if recording fails", async () => {
  configureSend("promotion-error", new Harness(), { record: () => { throw new Error("database unavailable"); } });
  const result = payload(await tool("simulate_transaction").run(MODEL_ARGS, send));
  assert.equal(result["error"]?.code, "RUN_NOT_SAVED");
  assert.equal(result["ticketId"], undefined);
});

test("a passing multi-step send creates exactly one ticket for the intact batch", async () => {
  const harness = new Harness();
  harness.resolve = () => ({ ...RESOLVED, steps: RESOLVED.steps.slice(0, 2) });
  configureSend("batch-passed", harness);
  const result = payload(await tool("simulate_transaction").run(
    { ...MODEL_ARGS, steps: MODEL_ARGS.steps.slice(0, 2) },
    { _meta: { [HOST_META_KEY]: { ...send._meta[HOST_META_KEY], expectedTransactionSteps: 2 } } },
  ));
  assert.equal(result["ticketCreated"], true, JSON.stringify(result));
  assert.equal(result["ticketId"], "batch-passed");
  const ticket = executionTicketStore.get("batch-passed", Date.now());
  assert.deepEqual(ticket?.transactionRequests.map((request) => request.stepIndex), [1, 2]);
  assert.equal(ticket?.simulation?.steps.length, 2);
  assert.equal(harness.openedWith.length, 1);
});

test("an incomplete batch is rejected before any simulation or ticket", async () => {
  const harness = new Harness();
  configureSend("batch-incomplete", harness);
  const context = { _meta: { [HOST_META_KEY]: { ...send._meta[HOST_META_KEY], expectedTransactionSteps: 4 } } };
  const result = payload(await tool("simulate_transaction").run(MODEL_ARGS, context));
  assert.equal(result["error"]?.code, "INCOMPLETE_TRANSACTION_BATCH");
  assert.equal(executionTicketStore.get("batch-incomplete", Date.now()), undefined);
  assert.equal(harness.openedWith.length, 0);
});

test("a post-policy denial leaves the wallet closed", async () => {
  const denied = new Harness();
  denied.post = () => ({ allowed: false, reasonCode: "limit" });
  configureSend("policy-denied-send", denied);
  const refused = payload(await tool("simulate_transaction").run(MODEL_ARGS, send));
  assert.equal(refused["status"], "post_policy_denied");
  assert.equal(executionTicketStore.get("policy-denied-send", Date.now()), undefined);
});

test("simulate_transaction refuses gas, nonce and fees: the simulator and the wallet set them", async () => {
  configureSimulateTransactionRuntime(createSimulateTransactionRuntime({
    orchestrator: { prepare: () => { throw new Error("must not be reached"); } },
    getContext: () => CONTEXT,
  }));
  const step = MODEL_ARGS.steps[0]!;
  for (const extra of [{ gas: "21000" }, { nonce: "0" }, { fees: { maxFeePerGas: "1", maxPriorityFeePerGas: "1" } }]) {
    const refused = await tool("simulate_transaction").run({ ...MODEL_ARGS, steps: [{ ...step, ...extra }] });
    assert.equal(refused.isError, true, JSON.stringify(extra));
    assert.equal(payload(refused)["error"]["code"], "INVALID_INPUT");
  }
});
