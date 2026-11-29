import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { closeDatabase, initDatabase } from "../../src/db/index.js";
import { createExecutionService, type Verification } from "../../src/execution/index.js";
import { configureHostRuntimes, readHostIdentity } from "../../src/mcp/host_runtime.js";
import { HOST_META_KEY } from "../../src/mcp/host_context.js";
import { tools } from "../../src/mcp/registry.js";
import { resetExecutionStatusRuntimeForTests } from "../../src/mcp/mcp_tools/execution_status.js";
import {
  configureExecutionTransactionsRuntime,
  resetExecutionTransactionsRuntimeForTests,
} from "../../src/mcp/mcp_tools/execution_transactions.js";
import {
  configureProposeTransactionRuntime,
  createProposeTransactionRuntime,
  resetProposeTransactionRuntimeForTests,
} from "../../src/mcp/mcp_tools/propose_transaction.js";
import {
  configureSimulationResultRuntime,
  resetSimulationResultRuntimeForTests,
} from "../../src/mcp/mcp_tools/simulation_result.js";
import { createOrchestrator, type HostContext } from "../../src/orchestrator/index.js";
import { executionTicketStore } from "../../src/repositories/execution-tickets/index.js";
import {
  getSimulationResult,
  listSimulationResultsForUser,
} from "../../src/repositories/orchestrator-runs/index.js";
import { StaticKeyProvider, testConfig, testLogger } from "../helpers.js";
import { CONTEXT, Harness, SECRETS, SECRET_ACCOUNT, SECRET_AMOUNT } from "../unit/orchestrator/fakes.js";

const MODEL_ARGS = {
  chainId: 31337,
  account: { type: "eoa", address: SECRET_ACCOUNT },
  steps: [1, 2, 3].map((n) => ({ kind: "native_transfer", to: `<Resolved${n}>`, value: SECRET_AMOUNT })),
};
const TX_HASH = `0x${"7a".repeat(32)}`;

let dir: string;

before(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mcp-sim-exec-db-")));
  const config = testConfig({ APP_DB_PATH: path.join(dir, "app.db") });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
});

after(() => {
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
  resetProposeTransactionRuntimeForTests();
  resetSimulationResultRuntimeForTests();
  resetExecutionStatusRuntimeForTests();
  resetExecutionTransactionsRuntimeForTests();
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

function service() {
  return createExecutionService({
    store: executionTicketStore,
    verifier: { verify: async (): Promise<Verification> => ({ kind: "pending" }) },
    logger: null,
  });
}

function assertNoSecrets(value: unknown, extra: readonly string[] = []) {
  const visible = JSON.stringify(value).toLowerCase();
  for (const secret of [...SECRETS, ...extra]) assert.ok(!visible.includes(secret.toLowerCase()), secret);
}

function configureSimulate(runId: string, harness = new Harness(), context: HostContext = CONTEXT) {
  configureProposeTransactionRuntime(createProposeTransactionRuntime({
    orchestrator: createOrchestrator({ ...harness.dependencies(), newRunId: () => runId }),
    getContext: () => context,
    ticketTtlMs: 60_000,
    newRequestId: () => "req-1",
  }));
}

function configurePropose(runId: string) {
  configureProposeTransactionRuntime(createProposeTransactionRuntime({
    orchestrator: createOrchestrator({ ...new Harness().dependencies(), newRunId: () => runId }),
    getContext: () => CONTEXT,
    ticketTtlMs: 60_000,
    newRequestId: () => "req-1",
  }));
}

function configureLookup(context: HostContext = CONTEXT) {
  const execution = service();
  configureSimulationResultRuntime({
    getContext: () => context,
    get: (id) => getSimulationResult(id),
    list: (userId, limit) => listSimulationResultsForUser(userId, limit),
    hasTicket: (id, ctx) => execution.getTicket(id, ctx).ok,
  });
}

// --- What the model can and cannot do ----------------------------------------------------------------------------

test("the new tools are registered and none of them can approve, sign or send", () => {
  for (const name of ["propose_transaction", "simulation_result", "execution_transactions"]) {
    const found = tool(name);
    assert.ok(!/approve|sign|submit|reject|send|broadcast/.test(found.name), found.name);
  }
});

test("the transaction tools fail closed until the host configures them", async () => {
  for (const [name, args] of [
    ["propose_transaction", { ...MODEL_ARGS, mode: "simulate" }],
    ["simulation_result", {}],
    ["execution_transactions", { ticketId: "x" }],
  ] as const) {
    const result = await tool(name).run(args);
    assert.equal(result.isError, true, name);
    assert.equal(payload(result)["error"]["code"], "INTERNAL_ERROR", name);
  }
});

test("the model cannot pass identity or request ids to the new tools", async () => {
  configureSimulate("sim-extra");
  configureLookup();
  for (const [name, args] of [
    ["propose_transaction", { ...MODEL_ARGS, mode: "simulate", userId: "admin" }],
    ["propose_transaction", { ...MODEL_ARGS, mode: "simulate", requestId: "mine" }],
    ["simulation_result", { simulationId: "x", userId: "admin" }],
    ["execution_transactions", { ticketId: "x", sessionId: "s" }],
  ] as const) {
    const result = await tool(name).run(args);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.equal(payload(result)["error"]["code"], "INVALID_INPUT");
  }
});

// --- propose_transaction (mode: simulate) ------------------------------------------------------------------------

test("a passing dry run is stored in simulation_results but makes no ticket and no ticketId", async () => {
  configureSimulate("sim-pass");
  const result = payload(await tool("propose_transaction").run({ ...MODEL_ARGS, mode: "simulate" }));

  assert.equal(result["status"], "simulation_passed");
  assert.equal(result["simulationId"], "sim-pass");
  assert.equal(result["stepCount"], 3);
  assert.equal(result["simulation"]["allSucceeded"], true);
  assert.equal("ticketId" in result, false, "nothing to track or sign");

  assert.equal(getSimulationResult("sim-pass")?.status, "awaiting_signature", "stored like any prepared run");
  assert.equal(executionTicketStore.get("sim-pass", Date.now()), undefined, "but no ticket exists");
  assertNoSecrets(result);
});

test("a denied dry run reports the deny with its simulationId", async () => {
  const harness = new Harness();
  harness.post = () => ({ allowed: false, reasonCode: "limit" });
  configureSimulate("sim-denied", harness);
  const result = payload(await tool("propose_transaction").run({ ...MODEL_ARGS, mode: "simulate" }));
  assert.equal(result["status"], "post_policy_denied");
  assert.equal(result["reasonCode"], "limit");
  assert.equal(result["simulationId"], "sim-denied");
  assert.equal(getSimulationResult("sim-denied")?.status, "post_policy_denied");
});

test("a dry run that could not be saved says so", async () => {
  configureProposeTransactionRuntime({
    orchestrator: createOrchestrator({ ...new Harness().dependencies(), newRunId: () => "sim-unsaved" }),
    getContext: () => CONTEXT,
    record: () => {},
    saveSimulation: () => {
      throw new Error("disk full");
    },
  });
  const result = await tool("propose_transaction").run({ ...MODEL_ARGS, mode: "simulate" });
  assert.equal(result.isError, true);
  assert.equal(payload(result)["error"]["code"], "RUN_NOT_SAVED");
});

// --- simulation_result -------------------------------------------------------------------------------------------

test("simulation_result tells dry runs from proposals, and lists the user's recent ones", async () => {
  configurePropose("sim-proposal");
  const proposed = payload(await tool("propose_transaction").run(MODEL_ARGS));
  assert.equal(proposed["status"], "awaiting_signature");
  configureLookup();

  const dry = payload(await tool("simulation_result").run({ simulationId: "sim-pass" }));
  assert.equal(dry["kind"], "dry_run");
  assert.equal(dry["status"], "simulation_passed");
  assert.equal("ticketId" in dry, false);

  const proposal = payload(await tool("simulation_result").run({ simulationId: "sim-proposal" }));
  assert.equal(proposal["kind"], "proposal");
  assert.equal(proposal["status"], "awaiting_signature");
  assert.equal(proposal["ticketId"], "sim-proposal");

  const listed = payload(await tool("simulation_result").run({ limit: 10 }));
  const ids = (listed["simulations"] as Array<{ simulationId: string; kind: string }>).map((s) => s.simulationId);
  for (const id of ["sim-pass", "sim-denied", "sim-proposal"]) assert.ok(ids.includes(id), id);
  assert.equal(ids.includes("sim-unsaved"), false);

  assertNoSecrets([dry, proposal, listed], [executionTicketStore.get("sim-proposal", Date.now())!.intentHash]);
});

test("another user's simulation answers like a missing one", async () => {
  configureLookup({ ...CONTEXT, userId: "someone-else" });
  for (const simulationId of ["sim-pass", "never-existed"]) {
    const result = await tool("simulation_result").run({ simulationId });
    assert.equal(result.isError, true);
    assert.equal(payload(result)["error"]["code"], "SIMULATION_NOT_FOUND");
  }
  const listed = payload(await tool("simulation_result").run({}));
  assert.deepEqual(listed["simulations"], []);
});

// --- execution_transactions --------------------------------------------------------------------------------------

test("execution_transactions shows one row per step as the user's wallet sends them", async () => {
  configurePropose("exec-1");
  payload(await tool("propose_transaction").run(MODEL_ARGS));
  const execution = service();
  configureExecutionTransactionsRuntime({ service: execution, getContext: () => CONTEXT });

  const before = payload(await tool("execution_transactions").run({ ticketId: "exec-1" }));
  assert.equal(before["status"], "awaiting_approval");
  assert.deepEqual(before["transactions"], [1, 2, 3].map((stepIndex) => ({ stepIndex, status: "not_sent", reasonCode: null })));

  // The user approves and their wallet sends step 1, in the app (not through a tool).
  const ticket = executionTicketStore.get("exec-1", Date.now());
  assert.ok(ticket);
  const claim = execution.claimStep(ticket.id, { stepIndex: 1 }, CONTEXT);
  assert.ok(claim.ok && claim.steps[0]?.attemptId);
  const { attemptId } = claim.steps[0];
  assert.ok(execution.authorizeWallet(ticket.id, { stepIndex: 1, attemptId }, CONTEXT).ok);
  const submitted = execution.submitStep(ticket.id, { stepIndex: 1, txHash: TX_HASH, attemptId }, CONTEXT);
  assert.ok(submitted.ok, JSON.stringify(submitted));

  const after = payload(await tool("execution_transactions").run({ ticketId: "exec-1" }));
  assert.equal(after["status"], "executing");
  assert.deepEqual(after["transactions"].map((t: { status: string }) => t.status), ["submitted", "not_sent", "not_sent"]);
  assertNoSecrets([before, after], [TX_HASH, ticket.intentHash]);
});

test("execution_transactions for an unknown ticket, or another user's, is not found", async () => {
  configureExecutionTransactionsRuntime({ service: service(), getContext: () => ({ ...CONTEXT, userId: "someone-else" }) });
  for (const ticketId of ["exec-1", "never-existed"]) {
    const result = await tool("execution_transactions").run({ ticketId });
    assert.equal(result.isError, true);
    assert.equal(payload(result)["error"]["code"], "TICKET_NOT_FOUND");
  }
});

// --- Host composition --------------------------------------------------------------------------------------------

test("host identity comes only from the environment, and is required", () => {
  assert.ok("missing" in readHostIdentity({}));
  assert.ok("missing" in readHostIdentity({ MCP_HOST_USER_ID: "u" }));
  assert.ok("missing" in readHostIdentity({ MCP_HOST_USER_ID: "u", MCP_HOST_SESSION_ID: "s", MCP_HOST_ACCOUNT_ADDRESS: "nope" }));

  const identity = readHostIdentity({
    MCP_HOST_USER_ID: "u",
    MCP_HOST_SESSION_ID: "s",
    MCP_HOST_ACCOUNT_ADDRESS: "0x1111111111111111111111111111111111111111",
  });
  assert.ok(!("missing" in identity));
  assert.deepEqual(identity.context, { userId: "u", sessionId: "s", walletId: "u", source: "USER" });
  assert.equal(identity.account?.type, "eoa");
});

test("without a caller (no _meta host, no MCP_HOST_*) every transaction call fails closed", async () => {
  const host = configureHostRuntimes({
    env: { ...process.env, APP_DB_PATH: path.join(dir, "app.db"), MCP_HOST_USER_ID: "", MCP_HOST_SESSION_ID: "" },
    prepare: async () => {
      throw new Error("must not be reached");
    },
    execution: service(),
  });
  assert.equal(host.enabled, true, String(host.reason));
  assert.equal(host.fallbackIdentity, false);
  for (const [name, args] of [
    ["execution_transactions", { ticketId: "exec-1" }],
    ["propose_transaction", { ...MODEL_ARGS, mode: "simulate" }],
    ["simulation_result", {}],
  ] as const) {
    const result = await tool(name).run(args);
    assert.equal(result.isError, true, name);
    assert.equal(payload(result)["error"]["code"], "INTERNAL_ERROR", name);
  }
});

test("each call acts for the signed-in user in its _meta, never another", async () => {
  configureHostRuntimes({
    env: { ...process.env, APP_DB_PATH: path.join(dir, "app.db") },
    prepare: async () => {
      throw new Error("must not be reached");
    },
    execution: service(),
  });
  const as = (userId: string) => ({
    _meta: { [HOST_META_KEY]: { userId, chatSessionId: CONTEXT.sessionId, turnId: "turn-1" } },
  });

  // exec-1 belongs to CONTEXT.userId (proposed earlier in this file).
  const owner = await tool("execution_transactions").run({ ticketId: "exec-1" }, as(CONTEXT.userId) as never);
  assert.ok(!owner.isError, JSON.stringify(payload(owner)));
  assert.equal(payload(owner)["transactions"].length, 3);

  const other = await tool("execution_transactions").run({ ticketId: "exec-1" }, as("someone-else") as never);
  assert.equal(payload(other)["error"]["code"], "TICKET_NOT_FOUND");

  // A malformed host is refused, not treated as "no host".
  const broken = await tool("execution_transactions").run(
    { ticketId: "exec-1" },
    { _meta: { [HOST_META_KEY]: { userId: "" } } } as never,
  );
  assert.equal(payload(broken)["error"]["code"], "INTERNAL_ERROR");
});

test("the signed-in wallet and chain in _meta apply by default and reject conflicting accounts", async () => {
  const seen: Array<{ account: unknown; chainId: unknown; context: HostContext }> = [];
  configureHostRuntimes({
    env: { ...process.env, APP_DB_PATH: path.join(dir, "app.db") },
    prepare: async (intent, context) => {
      seen.push({ account: intent["account"], chainId: intent.chainId, context });
      throw new Error("stop after recording");
    },
    execution: service(),
  });
  const wallet = "0x2222222222222222222222222222222222222222";
  const meta = {
    _meta: {
      [HOST_META_KEY]: {
        userId: "user-9",
        chatSessionId: "chat-9",
        walletAddress: wallet,
        walletChainId: 11155111,
      },
    },
  } as never;

  const conflict = await tool("propose_transaction").run({ ...MODEL_ARGS, mode: "simulate" }, meta);
  assert.equal(conflict.isError, true);
  assert.equal(payload(conflict)["error"]["code"], "INVALID_INPUT");

  await tool("propose_transaction").run({ mode: "simulate", steps: MODEL_ARGS.steps }, meta);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0]!.account, { type: "eoa", address: wallet });
  assert.equal(seen[0]!.chainId, 11155111);
  assert.deepEqual(seen[0]!.context, { userId: "user-9", sessionId: "chat-9", walletId: wallet, source: "USER" });
});

test("with host identity every transaction tool is configured with the host's context", async () => {
  const execution = service();
  const orchestrator = createOrchestrator({ ...new Harness().dependencies(), newRunId: () => "host-sim" });
  const prepared: string[] = [];
  const host = configureHostRuntimes({
    env: {
      ...process.env,
      APP_DB_PATH: path.join(dir, "app.db"),
      MCP_HOST_USER_ID: CONTEXT.userId,
      MCP_HOST_SESSION_ID: CONTEXT.sessionId,
      MCP_HOST_WALLET_ID: CONTEXT.walletId,
      MCP_HOST_ACCOUNT_ADDRESS: "",
      MCP_HOST_CHAIN_ID: "",
    },
    // The host makes a fresh request id per call; the harness's fixed reports are bound to "req-1".
    prepare: (intent, context) => {
      prepared.push(intent.requestId);
      return orchestrator.prepare({ ...intent, requestId: "req-1" }, context);
    },
    execution,
  });
  assert.equal(host.enabled, true, String(host.reason));

  const simulated = payload(await tool("propose_transaction").run({ ...MODEL_ARGS, mode: "simulate" }));
  assert.equal(simulated["status"], "simulation_passed");
  assert.match(String(prepared[0]), /^req-/, "the request id is made by the host");
  assert.equal(getSimulationResult("host-sim")?.userId, CONTEXT.userId);
  assert.equal(payload(await tool("simulation_result").run({ simulationId: "host-sim" }))["kind"], "dry_run");
  assert.equal(payload(await tool("execution_status").run({ ticketId: "exec-1" }))["status"], "executing");
  assert.equal(payload(await tool("execution_transactions").run({ ticketId: "exec-1" }))["transactions"].length, 3);
});

test("direct MCP callers of propose_transaction cannot bypass steps validation", async () => {
  configureSimulate("direct-check");
  const missingSteps = await tool("propose_transaction").run({ mode: "propose" });
  assert.equal(missingSteps.isError, true);
  assert.equal(payload(missingSteps)["error"]["code"], "INVALID_INPUT");

  const emptySteps = await tool("propose_transaction").run({ mode: "propose", steps: [] });
  assert.equal(emptySteps.isError, true);
  assert.equal(payload(emptySteps)["error"]["code"], "INVALID_INPUT");
});

test("propose_transaction validates calldata bytes before calling prepare over MCP", async (t) => {
  const contractCall = { kind: "contract_call", to: SECRET_ACCOUNT, value: "0" };
  const prepared: unknown[] = [];
  configureProposeTransactionRuntime({
    getContext: () => CONTEXT,
    orchestrator: {
      prepare: async (intent) => {
        prepared.push(intent.steps);
        return {
          result: {
            status: "pre_policy_denied", stage: "pre_policy", requestId: intent.requestId,
            stepIndex: 1, reasonCode: "test_denial",
          },
          hostOnly: { runId: "calldata-check", requestId: intent.requestId, steps: [] },
        };
      },
    },
    record: () => undefined,
  });
  const proposer = tool("propose_transaction");
  const server = new McpServer({ name: "calldata-test", version: "1.0.0" });
  const client = new Client({ name: "calldata-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  server.registerTool(proposer.name, { inputSchema: proposer.inputSchema }, proposer.run);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const call = (steps: readonly Record<string, string>[]) => client.callTool({
    name: proposer.name, arguments: { ...MODEL_ARGS, steps },
  });
  for (const [description, data] of [
    ["odd hex length", "0x123"],
    ["invalid hex character", "0x12g4"],
    ["missing prefix", "1234"],
  ] as const) {
    const result = await call([{ ...contractCall, data: "0x" }, { ...contractCall, data }]);
    assert.equal(result.isError, true, description);
    const error = (result.structuredContent as { error?: { code: string; details: unknown } } | undefined)?.error;
    assert.equal(error?.code, "INVALID_INPUT", description);
    assert.deepEqual(error?.details, [
      { field: "steps.1.data", issue: "Expected 0x-prefixed hex bytes" },
    ], description);
  }
  assert.deepEqual(prepared, []);

  const result = await call([{ ...contractCall, data: " 0x12aB " }]);
  assert.ok(!result.isError, JSON.stringify(result.content));
  assert.match(JSON.stringify(result.content), /pre_policy_denied/);
  assert.deepEqual(prepared, [[{ ...contractCall, data: "0x12aB" }]]);
});
