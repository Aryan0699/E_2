import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { closeDatabase, initDatabase } from "../../src/db/index.js";
import { createExecutionService, type Verification } from "../../src/execution/index.js";
import { configureHostRuntimes, readHostIdentity } from "../../src/mcp/host_runtime.js";
import { HOST_META_KEY } from "../../src/mcp/host_context.js";
import { tools } from "../../src/mcp/registry.js";
import {
  configureSimulateTransactionRuntime,
  createSimulateTransactionRuntime,
  resetSimulateTransactionRuntimeForTests,
} from "../../src/mcp/mcp_tools/simulate_transaction.js";
import { createOrchestrator, type HostContext } from "../../src/orchestrator/index.js";
import { executionTicketStore } from "../../src/repositories/execution-tickets/index.js";
import {
  getSimulationResult,
} from "../../src/repositories/orchestrator-runs/index.js";
import { StaticKeyProvider, testConfig, testLogger } from "../helpers.js";
import { CONTEXT, Harness, SECRETS, SECRET_ACCOUNT, SECRET_AMOUNT, SECRET_RECIPIENT } from "../unit/orchestrator/fakes.js";

const MODEL_ARGS = {
  chainId: 31337,
  account: { type: "eoa", address: SECRET_ACCOUNT },
  steps: [1, 2, 3].map((n) => ({ kind: "native_transfer", to: `<Resolved${n}>`, value: SECRET_AMOUNT })),
};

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
  configureSimulateTransactionRuntime(createSimulateTransactionRuntime({
    orchestrator: createOrchestrator({ ...harness.dependencies(), newRunId: () => runId }),
    getContext: () => context,
    newRequestId: () => "req-1",
  }));
}

// --- What the model can and cannot do ----------------------------------------------------------------------------

test("simulation is the only transaction tool that can progress a payment", () => {
  assert.ok(tool("simulate_transaction"));
  for (const name of ["execute_transaction", "execution_status", "execution_transactions", "simulation_result", "transaction_intent"]) {
    assert.ok(!tools.some((entry) => entry.name === name), name);
  }
});

test("the transaction tools fail closed until the host configures them", async () => {
  for (const [name, args] of [
    ["simulate_transaction", MODEL_ARGS],
  ] as const) {
    const result = await tool(name).run(args);
    assert.equal(result.isError, true, name);
    assert.equal(payload(result)["error"]["code"], "INTERNAL_ERROR", name);
  }
});

test("the model cannot pass identity or request ids to the new tools", async () => {
  configureSimulate("sim-extra");
  for (const [name, args] of [
    ["simulate_transaction", { ...MODEL_ARGS, userId: "admin" }],
    ["simulate_transaction", { ...MODEL_ARGS, requestId: "mine" }],
    ["simulate_transaction", { ...MODEL_ARGS, transactionMode: "send" }],
  ] as const) {
    const result = await tool(name).run(args);
    assert.equal(result.isError, true, JSON.stringify(args));
    assert.equal(payload(result)["error"]["code"], "INVALID_INPUT");
  }
});

// --- simulate_transaction ----------------------------------------------------------------------------------------

test("a passing dry run is stored in simulation_results but makes no ticket and no ticketId", async () => {
  configureSimulate("sim-pass");
  const result = payload(await tool("simulate_transaction").run(MODEL_ARGS));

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
  const result = payload(await tool("simulate_transaction").run(MODEL_ARGS));
  assert.equal(result["status"], "post_policy_denied");
  assert.equal(result["reasonCode"], "limit");
  assert.equal(result["simulationId"], "sim-denied");
  assert.equal(getSimulationResult("sim-denied")?.status, "post_policy_denied");
});

test("a dry run that could not be saved says so", async () => {
  configureSimulateTransactionRuntime({
    orchestrator: createOrchestrator({ ...new Harness().dependencies(), newRunId: () => "sim-unsaved" }),
    getContext: () => CONTEXT,
    save: () => {
      throw new Error("disk full");
    },
  });
  const result = await tool("simulate_transaction").run(MODEL_ARGS);
  assert.equal(result.isError, true);
  assert.equal(payload(result)["error"]["code"], "RUN_NOT_SAVED");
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
    env: { ...process.env, APP_DB_PATH: path.join(dir, "app.db") },
    prepare: async () => {
      throw new Error("must not be reached");
    },
    execution: service(),
  });
  assert.equal(host.enabled, true, String(host.reason));
  assert.equal(host.fallbackIdentity, false);
  for (const [name, args] of [
    ["simulate_transaction", MODEL_ARGS],
  ] as const) {
    const result = await tool(name).run(args);
    assert.equal(result.isError, true, name);
    assert.equal(payload(result)["error"]["code"], "INTERNAL_ERROR", name);
  }
});

test("malformed MCP host identity is rejected before simulation", async () => {
  configureSimulate("invalid-host");
  const broken = await tool("simulate_transaction").run(MODEL_ARGS, {
    _meta: { [HOST_META_KEY]: { userId: "" } },
  });
  assert.equal(payload(broken)["error"]["code"], "INTERNAL_ERROR");
  assert.equal(getSimulationResult("invalid-host"), undefined);
});

test("the signed-in wallet and chain in _meta override the model's proposal", async () => {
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
  await tool("simulate_transaction").run(MODEL_ARGS, {
    _meta: {
      [HOST_META_KEY]: {
        userId: "user-9",
        chatSessionId: "chat-9",
        walletAddress: wallet,
        walletChainId: 11155111,
      },
    },
  } as never);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0]!.account, { type: "eoa", address: wallet }, "the signed-in wallet wins over the model's");
  assert.equal(seen[0]!.chainId, 11155111, "the signed-in chain wins over the model's");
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
    },
    // The host makes a fresh request id per call; the harness's fixed reports are bound to "req-1".
    prepare: (intent, context) => {
      prepared.push(intent.requestId);
      return orchestrator.prepare({ ...intent, requestId: "req-1" }, context);
    },
    execution,
  });
  assert.equal(host.enabled, true, String(host.reason));

  const simulated = payload(await tool("simulate_transaction").run(MODEL_ARGS));
  assert.equal(simulated["status"], "simulation_passed");
  assert.match(String(prepared[0]), /^req-/, "the request id is made by the host");
  assert.equal(getSimulationResult("host-sim")?.userId, CONTEXT.userId);
  assert.equal(executionTicketStore.get("host-sim", Date.now()), undefined, "environment fallback is dry-run only");
  assert.equal(prepared.length, 1);
});

test("a native transfer draft stays private and only its own turn can simulate the exact built step", async () => {
  const harness = new Harness();
  harness.resolve = (intent) => intent;
  const orchestrator = createOrchestrator({ ...harness.dependencies(), newRunId: () => "draft-sim" });
  const host = configureHostRuntimes({
    env: { ...process.env, APP_DB_PATH: path.join(dir, "app.db") },
    prepare: (intent, context) => orchestrator.prepare({ ...intent, requestId: "req-1" }, context),
    execution: service(),
  });
  assert.equal(host.enabled, true, String(host.reason));
  const identity = {
    userId: "draft-owner", chatSessionId: "draft-chat", turnId: "draft-turn",
    walletAddress: SECRET_ACCOUNT, walletChainId: 31337, transactionMode: "send" as const,
  };
  const as = (changes: Partial<typeof identity> = {}) => ({ _meta: { [HOST_META_KEY]: { ...identity, ...changes } } });

  try {
    const built = await tool("build_txn").run({ to: SECRET_RECIPIENT, value: "0.987654321987654321" }, as());
    const draft = payload(built);
    assert.equal(built.isError, undefined, JSON.stringify(draft));
    assert.deepEqual(Object.keys(draft), ["draftId"]);
    assertNoSecrets(draft);

    for (const changes of [
      { userId: "other-user" }, { chatSessionId: "other-chat" }, { turnId: "other-turn" },
      { walletAddress: SECRET_RECIPIENT }, { walletChainId: 1 },
    ]) {
      const result = await tool("simulate_transaction").run(draft, as(changes));
      assert.equal(payload(result)["error"].code, "DRAFT_NOT_FOUND");
    }
    const mixed = await tool("simulate_transaction").run({ ...draft, ...MODEL_ARGS }, as());
    assert.equal(payload(mixed)["error"].code, "INVALID_INPUT");
    const inline = await tool("simulate_transaction").run({ steps: [MODEL_ARGS.steps[0]] }, as());
    assert.equal(payload(inline)["error"].code, "INVALID_INPUT");
    assert.equal(harness.openedWith.length, 0);

    const result = payload(await tool("simulate_transaction").run(draft, as()));
    assert.equal(result["status"], "simulation_passed", JSON.stringify(result));
    assertNoSecrets(result);
    const [intent] = harness.openedWith;
    assert.equal(intent?.chainId, 31337);
    assert.equal(intent?.account.address.toLowerCase(), SECRET_ACCOUNT.toLowerCase());
    assert.deepEqual(intent?.steps, [{ kind: "native_transfer", to: SECRET_RECIPIENT, value: SECRET_AMOUNT, data: "0x" }]);

    assert.equal(result["ticketId"], result["simulationId"]);
    assert.equal(result["ticketCreated"], true);
    const ticket = executionTicketStore.get(result["ticketId"], Date.now());
    assert.equal(ticket?.transactionRequests.length, 1);
    assert.ok(ticket?.simulation, "the saved simulation appears on the ticket");
    const repeat = payload(await tool("simulate_transaction").run(draft, as()));
    assert.equal(repeat["error"].code, "INVALID_INPUT");
    assert.equal(harness.openedWith.length, 1, "promotion does not rerun the simulation");
  } finally {
    await host.close();
  }
});
