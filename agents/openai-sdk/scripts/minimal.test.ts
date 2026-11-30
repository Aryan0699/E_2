import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RunContext, run, setTracingDisabled, Usage, type Model, type ModelRequest, type ModelResponse, type MCPServer } from "@openai/agents";
import type { ChatHost, ReferenceGate } from "../../../core/src/chat/agent-runtime.js";
import { InMemoryStateStore } from "../src/adapters/in-memory-store.js";
import { LocalSqliteStore } from "../src/adapters/local-sqlite-store.js";
import { createWalletAgent, interpretReply, modelInput, type WalletAgent, type WalletInput } from "../src/minimal/agent.js";
import { contentValue, contractBuildInput, DEFAULT_TOOLS, object, turnTools, type Observation } from "../src/minimal/tools.js";
import { createMinimalRuntime } from "../src/minimal/runtime.js";
import { errorFields, toolResultFields } from "../src/flow-log.js";
import './minimal-review.test.js';

setTracingDisabled(true);
const host: ChatHost = {
  userId: "user-a", chatSessionId: "chat-a", turnId: "turn-a", firewall: { verdict: "ALLOW", traceId: "trace-a" },
  walletAddress: "0x1111111111111111111111111111111111111111", walletChainId: 11155111,
  allowedChains: [{ chainId: 11155111, name: "Sepolia" }],
};
const references: ReferenceGate = {
  async resolveArgs(args) { return { ok: true, args }; },
  async maskOutput(text) { return text; },
};
const options = () => ({ signal: new AbortController().signal, onEvent: () => {} });

test("flow diagnostics identify invalid tools without logging provider payloads or private tool data", () => {
  const fields = errorFields({ name: "BadRequestError", status: 400, code: "tool_use_failed",
    message: "attempted to call tool 'JSON' which was not in request.tools; private prompt here",
    error: { failed_generation: "private generation", api_key: "secret" },
  });
  assert.deepEqual(fields, { error: "BadRequestError", http: 400, code: "tool_use_failed", invalid_tool: "JSON" });
  assert.deepEqual(toolResultFields([{ type: "text", text: JSON.stringify({ status: "pre_policy_denied", reasonCode: "LIMIT", privateValue: "secret" }) }]),
    { status: "pre_policy_denied", code: "LIMIT" });
});
const reply = (kind: string, text: string, evidence: string[] = []) => JSON.stringify({ kind, text, evidence });
function fakeServer(handler: MCPServer["callTool"]): MCPServer {
  return {
    name: "wallet-test", cacheToolsList: false,
    connect: async () => {}, close: async () => {}, invalidateToolsCache: async () => {},
    listTools: async () => DEFAULT_TOOLS.map((name) => ({
      name, description: name,
      inputSchema: { type: "object" as const, properties: { address: { type: "string" } }, required: ["address"], additionalProperties: false },
    })),
    callTool: handler,
  };
}
const content = (value: unknown) => [{ type: "text" as const, text: JSON.stringify(value) }];
const nativeReceipt = { to: "0x2222222222222222222222222222222222222222", value: "0x1" };
async function call(server: MCPServer, name: string, args: Record<string, unknown> = {}, caller = host) {
  const meta = await server.toolMetaResolver?.({ runContext: new RunContext(caller), serverName: server.name, toolName: name, arguments: args });
  return server.callTool(name, args, meta);
}
function wrapped(server: MCPServer, observations: Observation[] = [], caller = host, gate = references) {
  return turnTools({ server, references: gate, host: caller, allowedTools: DEFAULT_TOOLS, observations, onStart() {}, onEnd() {} });
}

test("final response fails closed on malformed JSON and unsupported tool claims", () => {
  assert.equal(interpretReply("I sent the funds!", []).status, "failed");
  assert.equal(interpretReply(reply("proposal", "Ready"), []).status, "failed");
  assert.equal(interpretReply(reply("result", "Balance", ["read_chain"]), []).status, "failed");
  assert.equal(interpretReply(reply("answer", "A wei is a unit of ETH."), []).status, "completed");
  const failed: Observation[] = [{ tool: "read_chain", failed: true, result: { error: { code: "RPC_FAILED" } } }];
  assert.equal(interpretReply(reply("result", "Balance", ["read_chain"]), failed).status, "failed");
});

test("transaction receipts override model prose, include dropped steps, and never claim broadcast", () => {
  const result = interpretReply("Bad JSON claiming funds were sent", [{ tool: "propose_transaction", failed: false, result: {
    status: "awaiting_signature", ticketId: "ticket-real", droppedSteps: [{ stepIndex: 1, reasonCode: "reverted" }],
  } }]);
  assert.equal(result.status, "completed");
  assert.match(result.text, /ticket-real/);
  assert.match(result.text, /nothing has been sent/);
  assert.match(result.text, /reverted/);
  const denied = interpretReply(reply("answer", "Done"), [{ tool: "propose_transaction", failed: true,
    result: { status: "pre_policy_denied", reasonCode: "LIMIT_EXCEEDED" } }]);
  assert.equal(denied.status, "failed");
  assert.match(denied.text, /LIMIT_EXCEEDED/);
});

test("original request and clarification are passed intact without raw host identity", () => {
  const input = modelInput({ request: "Simulate only <Placeholder_Number1> ETH", history: [],
    clarifications: [{ kind: "planner_question", stepId: null, question: "To whom?", answer: "<Placeholder_Public_address1>" }], host, options: options() });
  const serialized = JSON.stringify(input);
  assert.match(serialized, /Simulate only <Placeholder_Number1> ETH/);
  assert.match(serialized, /<Placeholder_Public_address1>/);
  assert.match(serialized, /<ConnectedWallet>/);
  assert.ok(!serialized.includes(host.walletAddress!));
  assert.ok(!serialized.includes(host.userId));
});

test("every default name exists in the real registry; real native builder and proposal handler compose", async () => {
  const { tools } = await import("../../../core/src/mcp/registry.js");
  const { configureProposeTransactionRuntime, resetProposeTransactionRuntimeForTests } = await import("../../../core/src/mcp/mcp_tools/propose_transaction.js");
  assert.deepEqual([...DEFAULT_TOOLS].sort(), tools.map((t) => t.name).sort());
  let observedValue: string | undefined;
  configureProposeTransactionRuntime({
    getContext: () => ({ userId: host.userId, sessionId: host.chatSessionId, walletId: host.walletAddress!, source: "USER" }),
    getAccount: () => ({ type: "eoa", address: host.walletAddress! }),
    getChainId: () => host.walletChainId,
    orchestrator: { async prepare(intent) {
      assert.ok(Array.isArray(intent.steps));
      const value = object(intent.steps[0]).value;
      assert.equal(typeof value, "string");
      observedValue = value as string;
      assert.equal(object(intent.account).address, host.walletAddress);
      // Stop at the deterministic policy boundary: this test creates no real ticket or fork.
      return { result: { status: "pre_policy_denied", requestId: intent.requestId, stage: "pre_policy", stepIndex: 0, reasonCode: "TEST_POLICY_DENIAL" } } as Awaited<ReturnType<import("../../../core/src/mcp/mcp_tools/propose_transaction.js").ProposeTransactionRuntime["orchestrator"]["prepare"]>>;
    } },
    record: async () => {},
  });
  try {
    const server = wrapped(fakeServer(async (name, args, meta) => {
      const tool = tools.find((t) => t.name === name)!;
      const result = await tool.run(args, { _meta: meta ?? undefined });
      return result.content as Awaited<ReturnType<MCPServer["callTool"]>>;
    }));
    const built = object(contentValue(await call(server, "build_txn", { to: "<ConnectedWallet>", value: "1.000000000000000001" })));
    assert.deepEqual(built, { status: "queued", queuedCount: 1 });
    const result = object(contentValue(await call(server, "propose_transaction")));
    assert.equal(observedValue, "1000000000000000001");
    assert.equal(result.reasonCode, "TEST_POLICY_DENIAL");
  } finally {
    resetProposeTransactionRuntimeForTests();
  }
});

test("tool boundary preserves schemas/names, sends trusted identity, resolves references and masks wallet", async () => {
  let received: Record<string, unknown> | null = null;
  let meta: Record<string, unknown> | null | undefined;
  const raw = fakeServer(async (_name, args, m) => { received = args; meta = m; return content({ address: args?.address }); });
  const observations: Observation[] = [];
  const server = wrapped(raw, observations);
  const output = contentValue(await call(server, "read_chain", { address: "<ConnectedWallet>", chain_id: host.walletChainId }));
  assert.equal((received as Record<string, unknown> | null)?.address, host.walletAddress);
  assert.equal(object(meta?.["wallet-agent/host"]).userId, host.userId);
  assert.equal(object(output).address, "<ConnectedWallet>");
  assert.ok(!JSON.stringify(observations).includes(host.walletAddress!));
  // Smart Contract Mode off (default): contract tools are hidden; on: every default tool is listed.
  const contractTools = ["build_standard_contract", "build_custom_contract"];
  assert.deepEqual((await server.listTools()).map((t) => t.name), DEFAULT_TOOLS.filter((t) => !contractTools.includes(t)));
  assert.deepEqual((await wrapped(raw, [], { ...host, contractMode: true }).listTools()).map((t) => t.name), [...DEFAULT_TOOLS]);
  assert.equal(object(object(contentValue(await call(server, "build_standard_contract", { chainId: 11155111 }))).error).code, "TOOL_NOT_ALLOWED");
  const blocked = object(contentValue(await call(server, "not_an_existing_tool")));
  assert.equal(object(blocked.error).code, "TOOL_NOT_ALLOWED");
});

test("failed reference resolution never reaches an MCP handler", async () => {
  let calls = 0;
  const server = wrapped(fakeServer(async () => { calls++; return content({}); }), [], host, {
    ...references, async resolveArgs() { return { ok: false, code: "REFERENCE_NOT_FOUND", message: "Missing reference" }; },
  });
  const r = object(contentValue(await call(server, "propose_transaction")));
  assert.equal(object(r.error).code, "REFERENCE_NOT_FOUND");
  assert.equal(calls, 0);
});

test("explicit resolve receives its original placeholder with host identity and masked output", async () => {
  let resolutions = 0;
  let masked = false;
  const gate: ReferenceGate = {
    async resolveArgs() { resolutions++; throw new Error("resolve must receive the original placeholder"); },
    async maskOutput(text, scope) { masked = true; assert.equal(scope.userId, host.userId); return text; },
  };
  const server = wrapped(fakeServer(async (name, args, meta) => {
    assert.equal(name, "resolve");
    assert.deepEqual(args, { placeholder: "<Placeholder_Public_address1>", tag: "public_address" });
    assert.equal(object(meta?.["wallet-agent/host"]).userId, host.userId);
    return content({ status: "SUCCESS", resolvedPlaceholder: "<Resolved1>" });
  }), [], host, gate);
  const result = object(contentValue(await call(server, "resolve", {
    placeholder: "<Placeholder_Public_address1>", tag: "public_address",
  })));
  assert.equal(result.resolvedPlaceholder, "<Resolved1>");
  assert.equal(resolutions, 0);
  assert.equal(masked, true);
});

test("parallel duplicate proposals invoke the existing backend tool once", async () => {
  let calls = 0;
  const server = wrapped(fakeServer(async (name) => {
    if (name === "build_txn") return content(nativeReceipt);
    calls++;
    await Promise.resolve();
    return content({ status: "awaiting_signature", ticketId: "one-ticket" });
  }));
  await call(server, "build_txn");
  await Promise.all([call(server, "propose_transaction"), call(server, "propose_transaction")]);
  assert.equal(calls, 1);
});

test("denied simulation prevents a later proposal; independent users do not share the stop state", async () => {
  const calls: string[] = [];
  const raw = fakeServer(async (name) => {
    if (name === "build_txn") return content(nativeReceipt);
    calls.push(name); return content({ status: "pre_policy_denied", reasonCode: "DENY" });
  });
  const first = wrapped(raw);
  await call(first, "build_txn");
  await call(first, "simulate_transaction");
  await call(first, "propose_transaction");
  assert.deepEqual(calls, ["simulate_transaction"]);
  const other = { ...host, userId: "user-b", chatSessionId: "chat-b" };
  const second = wrapped(raw, [], other);
  await call(second, "build_txn", {}, other);
  await call(second, "propose_transaction", {}, other);
  assert.deepEqual(calls, ["simulate_transaction", "propose_transaction"]);
});

test("real SDK loop calls an existing MCP tool and preserves its result for the next model call", async () => {
  const requests: ModelRequest[] = [];
  const scripted: Model = {
    async getResponse(request): Promise<ModelResponse> {
      requests.push(request);
      return {
        usage: new Usage(),
        output: requests.length === 1
          ? [{ type: "function_call", callId: "call-read", name: "read_chain", arguments: JSON.stringify({ address: "<ConnectedWallet>" }), status: "completed" }]
          : [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: reply("result", "Balance: 42 wei.", ["read_chain"]) }] }],
      };
    },
    async *getStreamedResponse() { throw new Error("Streaming not used"); },
  };
  let calls = 0;
  const agent = createWalletAgent({ model: "test-model", maxTurns: 4, references, allowedTools: ["read_chain"],
    server: fakeServer(async (_name, args, meta) => {
      calls++;
      assert.equal(args?.address, host.walletAddress);
      assert.equal(object(meta?.["wallet-agent/host"]).chatSessionId, host.chatSessionId);
      return content({ balance: "42" });
    }),
    invoke: async (agent, input, opts) => { agent.model = scripted; return run(agent, input, opts); },
  });
  const result = await agent.execute({ request: "My balance?", history: [], clarifications: [], host, options: options() });
  assert.equal(result.status, "completed");
  assert.equal(calls, 1);
  assert.equal(requests.length, 2);
  assert.match(JSON.stringify(requests[1]!.input), /42/);
});

test("a post-proposal model error returns the existing ticket and does not retry", async () => {
  let attempts = 0;
  const agent = createWalletAgent({ model: "test", maxTurns: 4, references, allowedTools: DEFAULT_TOOLS,
    server: fakeServer(async (name) => content(name === "build_txn" ? nativeReceipt : { status: "awaiting_signature", ticketId: "saved-before-error" })),
    invoke: async (agent) => {
      attempts++;
      await call(agent.mcpServers[0]!, "build_txn");
      await call(agent.mcpServers[0]!, "propose_transaction");
      throw new Error("Model failed after tool commit");
    },
  });
  const result = await agent.execute({ request: "Send", history: [], clarifications: [], host, options: options() });
  assert.match(result.text, /saved-before-error/);
  assert.equal(attempts, 1);
});

const runtimeFor = (store: InMemoryStateStore | LocalSqliteStore, agent: WalletAgent) => createMinimalRuntime({
  store, agent, historyLimit: 10, clarify: { ttlMs: 180_000, maxQuestions: 2 },
});

test("SQLite clarification survives close/reopen with original request, answers, and history", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "minimal-wallet-test-"));
  let store = new LocalSqliteStore(path.join(dir, "agent.db"));
  try {
    const first = runtimeFor(store, { async execute() { return { status: "waiting", text: "How much?" }; } });
    const waiting = await first.handle("Send ETH to <Placeholder_Public_address1>", host, options());
    assert.equal(waiting.status, "waiting");
    await first.close();
    store = new LocalSqliteStore(path.join(dir, "agent.db"));
    let input: WalletInput | undefined;
    const second = runtimeFor(store, { async execute(i) { input = i; return { status: "completed", text: "Test complete" }; } });
    const result = await second.handle("<Placeholder_Number1> ETH", host, options());
    assert.equal(result.runId, waiting.runId);
    assert.equal(input?.request, "Send ETH to <Placeholder_Public_address1>");
    assert.equal(input?.clarifications[0]?.answer, "<Placeholder_Number1> ETH");
    assert.equal(input?.history.length, 2);
    assert.equal(second.history(host.chatSessionId, 20).length, 4);
    assert.equal(store.getWaitingRun(host.chatSessionId), null);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true });
  }
});

test("wallet/chain changes cancel a pending action before the agent is called", async () => {
  let calls = 0;
  const runtime = runtimeFor(new InMemoryStateStore(), { async execute() { calls++; return { status: "waiting", text: "Amount?" }; } });
  await runtime.handle("Send ETH", host, options());
  const result = await runtime.handle("1 ETH", { ...host, walletChainId: 1 }, options());
  assert.equal(result.status, "cancelled");
  assert.equal(calls, 1);
});

test("cancel and question cap persist terminal state", async () => {
  const store = new InMemoryStateStore();
  const runtime = runtimeFor(store, { async execute() { return { status: "waiting", text: "Amount?" }; } });
  await runtime.handle("Send", host, options());
  assert.equal((await runtime.handle("/cancel", host, options())).status, "cancelled");
  assert.equal(store.getWaitingRun(host.chatSessionId), null);
  await runtime.handle("Send", host, options());
  await runtime.handle("unclear", host, options());
  const capped = await runtime.handle("still unclear", host, options());
  assert.equal(capped.status, "failed");
  assert.match(capped.text, /couldn't gather enough information/);
});

test("three clarification questions are asked; a still-vague third answer ends with not-enough-information", async () => {
  const store = new InMemoryStateStore();
  const runtime = createMinimalRuntime({
    store, agent: { async execute() { return { status: "waiting", text: "Which option?" }; } },
    historyLimit: 10, clarify: { ttlMs: 180_000, maxQuestions: 3 },
  });
  assert.equal((await runtime.handle("Make me a contract", host, options())).status, "waiting"); // question 1
  assert.equal((await runtime.handle("hmm", host, options())).status, "waiting"); // question 2
  assert.equal((await runtime.handle("not sure", host, options())).status, "waiting"); // question 3
  const end = await runtime.handle("whatever", host, options());
  assert.equal(end.status, "failed");
  assert.match(end.text, /after 3 questions/);
  assert.equal(store.getWaitingRun(host.chatSessionId), null);
});

test("the deploy question does not use up a clarification", async () => {
  const store = new InMemoryStateStore();
  let n = 0;
  const runtime = createMinimalRuntime({
    store, historyLimit: 10, clarify: { ttlMs: 180_000, maxQuestions: 1 },
    agent: { async execute() { n += 1; return n === 1 ? { status: "waiting", text: "Deploy?", deployQuestion: true } : { status: "waiting", text: "Which option?" }; } },
  });
  await runtime.handle("Build it", host, options());
  assert.equal((await runtime.handle("hmm", host, options())).status, "waiting"); // still allowed one real question
});

test("concurrent turns in one chat are rejected while another chat can progress", async () => {
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const runtime = runtimeFor(new InMemoryStateStore(), { async execute(i) {
    if (i.host.chatSessionId === host.chatSessionId) await barrier;
    return { status: "completed", text: "OK" };
  } });
  const pending = runtime.handle("hello", host, options());
  assert.equal((await runtime.handle("duplicate", host, options())).status, "failed");
  assert.equal((await runtime.handle("hello", { ...host, userId: "b", chatSessionId: "b" }, options())).status, "completed");
  release();
  assert.equal((await pending).status, "completed");
});

test("abort is persisted and does not become a successful turn", async () => {
  const controller = new AbortController();
  const store = new InMemoryStateStore();
  const runtime = runtimeFor(store, { async execute() { controller.abort(); return { status: "completed", text: "ignored" }; } });
  const result = await runtime.handle("hello", host, { signal: controller.signal, onEvent() {} });
  assert.equal(result.status, "cancelled");
  assert.equal(store.runs.get(result.runId!)?.status, "cancelled");
});

test("agent-facing preparation schemas are empty and builder descriptions promise only acknowledgements", async () => {
  const server = wrapped(fakeServer(async () => content({})));
  const tools = await server.listTools();
  for (const name of ["simulate_transaction", "propose_transaction"]) {
    assert.deepEqual(tools.find((t) => t.name === name)!.inputSchema, {
      type: "object", properties: {}, required: [], additionalProperties: false,
    });
  }
  assert.match(tools.find((t) => t.name === "build_smart_txn")!.description!, /queuedCount/);
  assert.match(tools.find((t) => t.name === "build_smart_txn")!.description!, /parameter_tags/);
});

test("ten private native builds retain exact amounts and reach preparation in order, without masking their receipts", async () => {
  const observations: Observation[] = [];
  const masked: string[] = [];
  const huge = "0xffffffffffffffffffffffffffffffff";
  let builds = 0;
  let prepared: unknown;
  const server = wrapped(fakeServer(async (name, args) => {
    if (name === "build_txn") return content({ ...nativeReceipt, value: builds++ === 0 ? huge : `0x${builds.toString(16)}` });
    prepared = structuredClone(args);
    return content({ status: "simulation_passed", simulationId: "private-batch" });
  }), observations, host, { ...references, async maskOutput(text) { masked.push(text); return text; } });
  for (let i = 1; i <= 10; i++) {
    assert.deepEqual(contentValue(await call(server, "build_txn")), { status: "queued", queuedCount: i });
  }
  assert.equal(object(object(contentValue(await call(server, "build_txn"))).error).code, "QUEUE_FULL");
  assert.equal(builds, 10);
  await call(server, "simulate_transaction");
  const steps = object(prepared).steps as Record<string, unknown>[];
  assert.equal(steps.length, 10);
  assert.deepEqual(steps[0], { kind: "native_transfer", to: nativeReceipt.to, value: BigInt(huge).toString(), data: "0x" });
  assert.deepEqual(steps.slice(1).map((step) => step.value), [2, 3, 4, 5, 6, 7, 8, 9, 10].map(String));
  for (const visible of [JSON.stringify(observations), ...masked]) {
    assert.ok(!visible.includes(nativeReceipt.to));
    assert.ok(!visible.includes(huge));
    assert.ok(!visible.includes(BigInt(huge).toString()));
  }
});

test("real smart builders queue ERC-20 and arbitrary payable calls with unchanged annotations", async () => {
  const { buildSmartTxn } = await import("../../../core/src/mcp/mcp_tools/build_smart_txn.js");
  const token = "0x3333333333333333333333333333333333333333";
  const transfer = await buildSmartTxn({ to: token, value: null, function_name: "transfer", input_types: ["address", "uint256"],
    output_types: null, parameters: [nativeReceipt.to, "9007199254740993"], parameter_tags: ["recipient_address", "amount_transferred"] });
  const payable = await buildSmartTxn({ to: token, value: "0.125", function_name: "deposit", input_types: [],
    output_types: null, parameters: [], parameter_tags: [] });
  let prepared: unknown;
  let i = 0;
  const server = wrapped(fakeServer(async (name, args) => {
    if (name === "build_smart_txn") return content([transfer, payable][i++]);
    prepared = args;
    return content({ status: "simulation_passed", simulationId: "smart" });
  }));
  assert.deepEqual(contentValue(await call(server, "build_smart_txn")), { status: "queued", queuedCount: 1 });
  assert.deepEqual(contentValue(await call(server, "build_smart_txn")), { status: "queued", queuedCount: 2 });
  await call(server, "simulate_transaction");
  assert.deepEqual(object(prepared).steps, [
    { kind: "erc20_transfer", ...transfer, value: "0" },
    { kind: "contract_call", ...payable, value: "125000000000000000" },
  ]);
});

test("failed and malformed builds append nothing; preparation cannot accept inline transactions or an empty queue", async () => {
  let builds = 0;
  let preparations = 0;
  const server = wrapped(fakeServer(async (name) => {
    if (name === "build_txn") return content([ { error: { code: "INVALID_INPUT" } }, { to: "invalid", value: "0x1" }, nativeReceipt ][builds++]);
    preparations++;
    return content({ status: "simulation_passed" });
  }));
  const code = (value: unknown) => object(object(value).error).code;
  assert.equal(code(contentValue(await call(server, "simulate_transaction"))), "QUEUE_EMPTY");
  assert.equal(code(contentValue(await call(server, "build_txn"))), "INVALID_INPUT");
  assert.equal(code(contentValue(await call(server, "build_txn"))), "INVALID_BUILDER_RESULT");
  assert.deepEqual(contentValue(await call(server, "build_txn")), { status: "queued", queuedCount: 1 });
  for (const args of [{ steps: [] }, { chainId: 1 }, { account: {} }]) {
    assert.equal(code(contentValue(await call(server, "propose_transaction", args))), "INVALID_INPUT");
  }
  assert.equal(preparations, 0);
  await call(server, "simulate_transaction");
  assert.equal(preparations, 1);
});

test("parallel builds and preparation reserve their order before asynchronous reference resolution", async () => {
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const received: string[] = [];
  const gate: ReferenceGate = { ...references, async resolveArgs(args) {
    if (args?.to === "first") { entered(); await barrier; }
    return { ok: true, args };
  } };
  const server = wrapped(fakeServer(async (name, args) => {
    received.push(name === "build_txn" ? String(args?.to) : name);
    if (name === "build_txn") return content({ ...nativeReceipt, value: args?.to === "first" ? "0x1" : "0x2" });
    assert.deepEqual((args?.steps as Record<string, unknown>[]).map((step) => step.value), ["1", "2"]);
    return content({ status: "simulation_passed" });
  }), [], host, gate);
  const pending = [call(server, "build_txn", { to: "first" }), call(server, "build_txn", { to: "second" }), call(server, "simulate_transaction")];
  await started;
  assert.deepEqual(received, []);
  release();
  await Promise.all(pending);
  assert.deepEqual(received, ["first", "second", "simulate_transaction"]);
});

test("successful simulation freezes a reusable batch; late builds and duplicate proposals cannot change it", async () => {
  const batches: unknown[] = [];
  const server = wrapped(fakeServer(async (name, args) => {
    if (name === "build_txn") return content(nativeReceipt);
    batches.push(structuredClone(args));
    // Even an internal callee mutating its payload must not change the frozen queue.
    object((args?.steps as unknown[])[0]).value = "999";
    return content(name === "simulate_transaction" ? { status: "simulation_passed" } : { status: "awaiting_signature", ticketId: "once" });
  }));
  await call(server, "build_txn");
  await call(server, "simulate_transaction");
  const late = object(contentValue(await call(server, "build_txn")));
  assert.equal(object(late.error).code, "QUEUE_FROZEN");
  await Promise.all([call(server, "propose_transaction"), call(server, "propose_transaction")]);
  assert.equal(batches.length, 2);
  assert.deepEqual(batches[0], batches[1]);
});

test("a builder completing after cancellation cannot repopulate a discarded queue", async () => {
  const controller = new AbortController();
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const server = turnTools({ server: fakeServer(async () => { entered(); await barrier; return content(nativeReceipt); }),
    references, host, allowedTools: DEFAULT_TOOLS, observations: [], signal: controller.signal, onStart() {}, onEnd() {} });
  const pending = call(server, "build_txn");
  await started;
  controller.abort();
  release();
  const result = object(contentValue(await pending));
  assert.equal(object(result.error).code, "CANCELLED");
  assert.equal(object(object(contentValue(await call(server, "simulate_transaction"))).error).code, "CANCELLED");
});

test("an acknowledgement masking failure discards the batch and stops preparation", async () => {
  let preparations = 0;
  const observations: Observation[] = [];
  const server = wrapped(fakeServer(async (name) => {
    if (name === "build_txn") return content(nativeReceipt);
    preparations++;
    return content({ status: "simulation_passed" });
  }), observations, host, { ...references, async maskOutput(text) {
    if (text.includes('"queuedCount"')) throw new Error("Output masking unavailable");
    return text;
  } });
  await assert.rejects(call(server, "build_txn"), /Output masking unavailable/);
  assert.equal(object(object(contentValue(await call(server, "simulate_transaction"))).error).code, "PREPARATION_STOPPED");
  assert.equal(preparations, 0);
  assert.ok(!JSON.stringify(observations).includes(nativeReceipt.to));
});

test("simultaneous invocations keep separate batches and require a connected host wallet", async () => {
  const received: Record<string, unknown>[] = [];
  const raw = fakeServer(async (name, args, meta) => {
    if (name === "build_txn") return content({ ...nativeReceipt, value: args?.value === "first" ? "0x1" : "0x2" });
    received.push({ args, host: meta?.["wallet-agent/host"] });
    return content({ status: "simulation_passed" });
  });
  const other = { ...host, userId: "other-user", chatSessionId: "other-chat", walletAddress: "0x4444444444444444444444444444444444444444", walletChainId: 1 };
  const first = wrapped(raw);
  const second = wrapped(raw, [], other);
  await Promise.all([call(first, "build_txn", { value: "first" }), call(second, "build_txn", { value: "second" }, other)]);
  await Promise.all([call(first, "simulate_transaction"), call(second, "simulate_transaction", {}, other)]);
  assert.equal(received.length, 2);
  for (const record of received) {
    const caller = object(record.host);
    const step = object((object(record.args).steps as unknown[])[0]);
    assert.equal(step.value, caller.userId === host.userId ? "1" : "2");
  }
  const disconnected = { ...host, walletAddress: undefined };
  const third = wrapped(raw, [], disconnected);
  await call(third, "build_txn", { value: "first" }, disconnected);
  assert.equal(object(object(contentValue(await call(third, "simulate_transaction", {}, disconnected))).error).code, "CONNECTED_WALLET_REQUIRED");
  assert.equal(received.length, 2);
});

test("agent completion and clarification dispose queues; a resumed invocation cannot inherit builds", async () => {
  const servers: MCPServer[] = [];
  const agent = createWalletAgent({ model: "test", maxTurns: 4, references, allowedTools: DEFAULT_TOOLS,
    server: fakeServer(async (name) => {
      assert.equal(name, "build_txn");
      return content(nativeReceipt);
    }),
    invoke: async (agent) => {
      const server = agent.mcpServers[0]!;
      servers.push(server);
      if (servers.length === 1) {
        await call(server, "build_txn");
        return { finalOutput: reply("question", "Which token?", ["build_txn"]) };
      }
      assert.equal(object(object(contentValue(await call(server, "simulate_transaction"))).error).code, "QUEUE_EMPTY");
      return { finalOutput: reply("failure", "No batch") };
    },
  });
  assert.equal((await agent.execute({ request: "Send", history: [], clarifications: [], host, options: options() })).status, "waiting");
  assert.equal(object(object(contentValue(await call(servers[0]!, "build_txn"))).error).code, "CANCELLED");
  await agent.execute({ request: "Send", history: [], clarifications: [], host: { ...host, turnId: "next" }, options: options() });
  assert.equal(servers.length, 2);
});

test("real SDK builder output contains only an acknowledgement in subsequent model context", async () => {
  const requests: ModelRequest[] = [];
  let proposed = false;
  const scripted: Model = {
    async getResponse(request): Promise<ModelResponse> {
      requests.push(request);
      const n = requests.length;
      return { usage: new Usage(), output: n < 3 ? [{ type: "function_call", callId: `queue-${n}`,
        name: n === 1 ? "build_txn" : "propose_transaction", arguments: JSON.stringify(n === 1 ? { to: "<Placeholder_Public_address1>", value: "1" } : {}),
        status: "completed" }] : [{ type: "message", role: "assistant", status: "completed",
        content: [{ type: "output_text", text: reply("proposal", "Ready", ["propose_transaction"]) }] }] };
    },
    async *getStreamedResponse() { throw new Error("Streaming not used"); },
  };
  const agent = createWalletAgent({ model: "test", maxTurns: 4, references, allowedTools: DEFAULT_TOOLS,
    server: fakeServer(async (name, args) => {
      if (name === "build_txn") return content({ ...nativeReceipt, value: "0xde0b6b3a7640000" });
      proposed = true;
      assert.equal(object((args?.steps as unknown[])[0]).value, "1000000000000000000");
      return content({ status: "awaiting_signature", ticketId: "sdk-queued-ticket" });
    }), invoke: async (agent, input, opts) => { agent.model = scripted; return run(agent, input, opts); },
  });
  const result = await agent.execute({ request: "Send to <Placeholder_Public_address1>", history: [], clarifications: [], host, options: options() });
  assert.equal(proposed, true);
  assert.match(result.text, /sdk-queued-ticket/);
  assert.match(JSON.stringify(requests[1]!.input), /queuedCount/);
  for (const request of requests) {
    const visible = JSON.stringify(request.input);
    assert.ok(!visible.includes(nativeReceipt.to));
    assert.ok(!visible.includes("0xde0b6b3a7640000"));
    assert.ok(!visible.includes("1000000000000000000"));
  }
});

test("a contract poll keeps the original spec for the reviewer instead of replacing it with a bare jobId", () => {
  const spec = { chainId: 11155111, name: "Hyperion", symbol: "hyp", description: "ERC20 with votes" };
  assert.deepEqual(contractBuildInput({}, spec), spec);
  assert.deepEqual(contractBuildInput(spec, { chainId: 11155111, jobId: "job-1" }), { ...spec, jobId: "job-1" });
  // Nothing to preserve: the poll is recorded as given.
  assert.deepEqual(contractBuildInput({}, { chainId: 11155111, jobId: "job-1" }), { chainId: 11155111, jobId: "job-1" });
  // A new full spec replaces the old one.
  const other = { chainId: 11155111, name: "Other", description: "x" };
  assert.deepEqual(contractBuildInput(spec, other), other);
});
