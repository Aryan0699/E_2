import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { closeDatabase, initDatabase } from "../../src/db/index.js";
import { createExecutionService, type Verification } from "../../src/execution/index.js";
import { tools } from "../../src/mcp/registry.js";
import {
  configureExecutionStatusRuntime,
  resetExecutionStatusRuntimeForTests,
} from "../../src/mcp/mcp_tools/execution_status.js";
import {
  proposeTransaction,
  ProposeTransactionSchema,
  configureProposeTransactionRuntime,
  createProposeTransactionRuntime,
  resetProposeTransactionRuntimeForTests,
} from "../../src/mcp/mcp_tools/propose_transaction.js";
import {
  createOrchestrator,
  type HostContext,
  type OrchestratorRun,
  type UnresolvedExecutionIntent,
} from "../../src/orchestrator/index.js";
import { saveSwapContinuation } from '../../src/repositories/swap-continuations.repository.js';
import { executionTicketStore } from "../../src/repositories/execution-tickets/index.js";
import { getOrchestratorRun } from "../../src/repositories/orchestrator-runs/index.js";
import { StaticKeyProvider, testConfig, testLogger } from "../helpers.js";
import { CONTEXT, Harness, SECRETS, SECRET_ACCOUNT, SECRET_AMOUNT } from "../unit/orchestrator/fakes.js";

const MODEL_ARGS = {
  chainId: 31337,
  account: { type: "eoa", address: SECRET_ACCOUNT },
  steps: [1, 2, 3].map((n) => ({ kind: "native_transfer", to: `<Resolved${n}>`, value: SECRET_AMOUNT })),
};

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
  resetProposeTransactionRuntimeForTests();
  resetExecutionStatusRuntimeForTests();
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

/** A recording stand-in for the orchestrator's prepare(). */
function fakeOrchestrator(status: OrchestratorRun["result"]["status"] = "awaiting_signature") {
  const calls: Array<{ intent: UnresolvedExecutionIntent; context: HostContext }> = [];
  return {
    calls,
    orchestrator: {
      async prepare(intent: UnresolvedExecutionIntent, context: HostContext): Promise<OrchestratorRun> {
        calls.push({ intent, context });
        const result = status === "awaiting_signature"
          ? {
            status, requestId: intent.requestId, stage: "handoff", ticketId: "run-x", stepCount: 3,
            simulation: { allSucceeded: true, failedStep: null, balanceChangesExplained: true, notices: [], steps: [] },
          }
          : { status: "post_policy_denied", requestId: intent.requestId, stage: "post_policy", stepIndex: 1, reasonCode: "limit" };
        return { result: result as OrchestratorRun["result"], hostOnly: { runId: "run-x", requestId: intent.requestId, steps: [] } };
      },
    },
  };
}

// --- What the model can and cannot do ----------------------------------------------------------------------------

test("the model can propose and read status, but no tool approves, signs, submits or rejects", () => {
  assert.ok(tools.some((t) => t.name === "propose_transaction"));
  assert.ok(tools.some((t) => t.name === "execution_status"));
  for (const t of tools) {
    assert.ok(!/approve|sign|submit|reject|send|broadcast/.test(t.name), `unexpected tool ${t.name}`);
  }
});

test("the host supplies context, request id, account and chain; the model cannot", async () => {
  const fake = fakeOrchestrator();
  const records: unknown[] = [];
  const hostAccount = { type: "eoa" as const, address: "0x1111111111111111111111111111111111111111" };
  configureProposeTransactionRuntime({
    orchestrator: fake.orchestrator,
    getContext: () => CONTEXT,
    getAccount: () => hostAccount,
    getChainId: () => 11155111,
    record: (input) => void records.push(input),
    newRequestId: () => "host-request-1",
  });

  const result = await tool("propose_transaction").run(MODEL_ARGS);
  assert.ok(!result.isError);
  assert.equal(payload(result)["status"], "awaiting_signature");

  const [call] = fake.calls;
  assert.ok(call);
  assert.deepEqual(call.context, CONTEXT);
  assert.equal(call.intent.requestId, "host-request-1");
  assert.deepEqual(call.intent["account"], hostAccount, "the connected account wins over the model's");
  assert.equal(call.intent.chainId, 11155111, "the connected chain wins over the model's");
  assert.equal((call.intent["steps"] as Array<{ data: string }>)[0]?.data, "0x", "a native transfer gets empty calldata");
  assert.equal(records.length, 1);

  for (const extra of [{ requestId: "mine" }, { userId: "admin" }, { approved: true }]) {
    const refused = await tool("propose_transaction").run({ ...MODEL_ARGS, ...extra });
    assert.equal(refused.isError, true, JSON.stringify(extra));
    assert.equal(payload(refused)["error"]["code"], "INVALID_INPUT");
  }
});

test("without a host account the model's is used; with neither, the model is asked to find out", async () => {
  const fake = fakeOrchestrator();
  configureProposeTransactionRuntime({ orchestrator: fake.orchestrator, getContext: () => CONTEXT, record: () => undefined });
  await tool("propose_transaction").run(MODEL_ARGS);
  assert.deepEqual(fake.calls[0]?.intent["account"], MODEL_ARGS.account);

  const { account: _, ...withoutAccount } = MODEL_ARGS;
  const result = await tool("propose_transaction").run(withoutAccount);
  assert.equal(result.isError, true);
  assert.equal(payload(result)["error"]["code"], "INVALID_INPUT");
  assert.equal(fake.calls.length, 1, "nothing was checked without an account");
});

test("if the run cannot be stored, the model never sees a ticketId", async () => {
  configureProposeTransactionRuntime({
    orchestrator: fakeOrchestrator().orchestrator,
    getContext: () => CONTEXT,
    record: () => { throw new Error(`disk full ${SECRETS[0]}`); },
  });
  const result = await tool("propose_transaction").run(MODEL_ARGS);
  assert.equal(result.isError, true);
  const text = JSON.stringify(result);
  assert.equal(payload(result)["error"]["code"], "RUN_NOT_SAVED");
  assert.ok(!text.includes("ticketId") && !text.includes("run-x"));
  for (const secret of SECRETS) assert.ok(!text.includes(secret));
});

test("unconfigured tools fail closed", async () => {
  for (const [name, args] of [["propose_transaction", MODEL_ARGS], ["execution_status", { ticketId: "x" }]] as const) {
    const result = await tool(name).run(args);
    assert.equal(result.isError, true);
    assert.equal(payload(result)["error"]["code"], "INTERNAL_ERROR");
  }
});

// --- The real path through storage -------------------------------------------------------------------------------

test("propose → stored run and ticket → status → the user approves in the app → status", async () => {
  const harness = new Harness();
  const orchestrator = createOrchestrator({ ...harness.dependencies(), newRunId: () => "mcp-run-1" });
  configureProposeTransactionRuntime(createProposeTransactionRuntime({
    orchestrator,
    getContext: () => CONTEXT,
    ticketTtlMs: 60_000,
    newRequestId: () => "req-1",
  }));
  const service = createExecutionService({
    store: executionTicketStore,
    verifier: { verify: async (): Promise<Verification> => ({ kind: "pending" }) },
    logger: null,
  });
  configureExecutionStatusRuntime({ service, getContext: () => CONTEXT });

  const proposed = payload(await tool("propose_transaction").run(MODEL_ARGS));
  assert.equal(proposed["status"], "awaiting_signature");
  assert.equal(proposed["ticketId"], "mcp-run-1");
  assert.equal(getOrchestratorRun("mcp-run-1")?.status, "awaiting_signature", "the run record is stored too");

  const waiting = payload(await tool("execution_status").run({ ticketId: "mcp-run-1" }));
  assert.deepEqual(waiting, { ticketId: "mcp-run-1", status: "awaiting_approval", stepCount: 3, executedSteps: 0, reasonCode: null });

  // The user approves in the app (HTTP → ExecutionService), not through a tool.
  const ticket = executionTicketStore.get("mcp-run-1", Date.now());
  assert.ok(ticket);
  assert.ok(service.approve(ticket.id, { intentHash: ticket.intentHash }, CONTEXT).ok);

  const approved = payload(await tool("execution_status").run({ ticketId: "mcp-run-1" }));
  assert.equal(approved["status"], "approved");

  const visible = JSON.stringify([proposed, waiting, approved]).toLowerCase();
  for (const secret of [...SECRETS, ticket.intentHash]) assert.ok(!visible.includes(secret.toLowerCase()), secret);
});

test("a denied proposal is stored as a run but makes no ticket", async () => {
  const harness = new Harness();
  harness.post = () => ({ allowed: false, reasonCode: "limit" });
  configureProposeTransactionRuntime(createProposeTransactionRuntime({
    orchestrator: createOrchestrator({ ...harness.dependencies(), newRunId: () => "mcp-run-denied" }),
    getContext: () => CONTEXT,
    ticketTtlMs: 60_000,
    newRequestId: () => "req-1",
  }));
  const result = payload(await tool("propose_transaction").run(MODEL_ARGS));
  assert.equal(result["status"], "post_policy_denied");
  assert.equal(getOrchestratorRun("mcp-run-denied")?.status, "post_policy_denied");
  assert.equal(executionTicketStore.get("mcp-run-denied", Date.now()), undefined);
});

test("status for an unknown ticket, or another user's, is not found", async () => {
  const service = createExecutionService({
    store: executionTicketStore,
    verifier: { verify: async (): Promise<Verification> => ({ kind: "pending" }) },
    logger: null,
  });
  configureExecutionStatusRuntime({ service, getContext: () => ({ ...CONTEXT, userId: "someone-else" }) });
  for (const ticketId of ["mcp-run-1", "never-existed"]) {
    const result = await tool("execution_status").run({ ticketId });
    assert.equal(result.isError, true);
    assert.equal(payload(result)["error"]["code"], "TICKET_NOT_FOUND");
  }
});

// --- Stopping a proposal ------------------------------------------------------------------------------------------

function realExecutionService() {
  return createExecutionService({
    store: executionTicketStore,
    verifier: { verify: async (): Promise<Verification> => ({ kind: "pending" }) },
    logger: null,
  });
}

/** Runs propose_transaction with a stop signal, as the MCP SDK passes it. */
function proposeWithSignal(signal: AbortSignal) {
  return tool("propose_transaction").run(MODEL_ARGS, { signal } as never);
}

test("stopped during the checks: nothing is saved and the call is cancelled", async () => {
  const harness = new Harness();
  const orchestrator = createOrchestrator({ ...harness.dependencies(), newRunId: () => "mcp-run-stop-early" });
  const controller = new AbortController();
  configureProposeTransactionRuntime(createProposeTransactionRuntime({
    orchestrator: {
      prepare: async (intent, context) => {
        const run = await orchestrator.prepare(intent, context);
        controller.abort("stopped by user"); // the user presses Stop while the checks run
        return run;
      },
    },
    getContext: () => CONTEXT,
    ticketTtlMs: 60_000,
    newRequestId: () => "req-1",
    execution: realExecutionService(),
  }));

  const result = await proposeWithSignal(controller.signal);
  assert.equal(result.isError, true);
  assert.equal(payload(result)["error"]["code"], "CANCELLED");
  assert.equal(getOrchestratorRun("mcp-run-stop-early"), undefined, "no run record");
  assert.equal(executionTicketStore.get("mcp-run-stop-early", Date.now()), undefined, "no ticket");
});

test("stopped while saving: the ticket is saved but rejected, so it can never be signed", async () => {
  const harness = new Harness();
  const controller = new AbortController();
  const runtime = createProposeTransactionRuntime({
    orchestrator: createOrchestrator({ ...harness.dependencies(), newRunId: () => "mcp-run-stop-late" }),
    getContext: () => CONTEXT,
    ticketTtlMs: 60_000,
    newRequestId: () => "req-1",
    execution: realExecutionService(),
  });
  configureProposeTransactionRuntime({
    ...runtime,
    record: async (input) => {
      await runtime.record(input);
      controller.abort("stopped by user"); // the user presses Stop while the ticket is being saved
    },
  });

  const result = await proposeWithSignal(controller.signal);
  assert.equal(result.isError, true);
  assert.equal(payload(result)["error"]["code"], "CANCELLED");
  assert.ok(!JSON.stringify(payload(result)).includes("mcp-run-stop-late"), "the model never gets the ticketId");

  const ticket = executionTicketStore.get("mcp-run-stop-late", Date.now());
  assert.ok(ticket, "the save finished, so the ticket exists");
  assert.equal(ticket.status, "rejected");
  assert.equal(ticket.reasonCode, "run_cancelled");
  assert.equal(
    realExecutionService().approve(ticket.id, { intentHash: ticket.intentHash }, CONTEXT).ok,
    false,
    "a voided ticket cannot be approved",
  );
});

test("stopped while saving, without an execution service: still cancelled (ticket cannot be voided)", async () => {
  const harness = new Harness();
  const controller = new AbortController();
  const runtime = createProposeTransactionRuntime({
    orchestrator: createOrchestrator({ ...harness.dependencies(), newRunId: () => "mcp-run-stop-noexec" }),
    getContext: () => CONTEXT,
    ticketTtlMs: 60_000,
    newRequestId: () => "req-1",
  });
  configureProposeTransactionRuntime({
    ...runtime,
    record: async (input) => {
      await runtime.record(input);
      controller.abort("stopped by user");
    },
  });

  const result = await proposeWithSignal(controller.signal);
  assert.equal(payload(result)["error"]["code"], "CANCELLED");
  assert.equal(executionTicketStore.get("mcp-run-stop-noexec", Date.now())?.status, "awaiting_approval");
});

test("continuation metadata commits with its approval ticket, and a failed link rolls back both", async () => {
  const configure = (id: string) => configureProposeTransactionRuntime(createProposeTransactionRuntime({
    orchestrator: createOrchestrator({ ...new Harness().dependencies(), newRunId: () => id }),
    getContext: () => CONTEXT, ticketTtlMs: 60_000, newRequestId: () => "req-1",
  }));
  configure("hook-success");
  const args = ProposeTransactionSchema.parse(MODEL_ARGS);
  await proposeTransaction(args, {}, (result) => {
    if (result.status === "awaiting_signature") {
      saveSwapContinuation(result.ticketId, { tokenIn: "USDC", tokenOut: "LINK", amountIn: "1", slippageBps: 50 });
    }
  });
  assert.equal(executionTicketStore.get("hook-success", Date.now())?.swapContinuation?.state, "pending");

  configure("hook-rollback");
  await assert.rejects(proposeTransaction(args, {}, () => { throw new Error("link failed"); }), { code: "RUN_NOT_SAVED" });
  assert.equal(executionTicketStore.get("hook-rollback", Date.now()), undefined);
  assert.equal(getOrchestratorRun("hook-rollback"), undefined);
});
