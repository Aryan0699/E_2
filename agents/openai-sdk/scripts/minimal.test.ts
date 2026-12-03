import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { RunContext, run, setTracingDisabled, Usage, type Model, type ModelRequest, type ModelResponse, type MCPServer } from "@openai/agents";
import type { ChatHost, ReferenceGate } from "../../../core/src/chat/agent-runtime.js";
import { InMemoryStateStore } from "../src/adapters/in-memory-store.js";
import { LocalSqliteStore } from "../src/adapters/local-sqlite-store.js";
import { createWalletAgent, interpretReply, modelInput, modelTraceSummary, type WalletAgent, type WalletInput } from "../src/minimal/agent.js";
import { contentValue, contractBuildInput, DEFAULT_TOOLS, LEGACY_TOOLS, object, turnTools, type Observation } from "../src/minimal/tools.js";
// Legacy direct-proposal coverage: these tests include propose_transaction explicitly.
const ALL_TOOLS = [...DEFAULT_TOOLS, ...LEGACY_TOOLS] as readonly string[];
import { createMinimalRuntime } from "../src/minimal/runtime.js";
import { agentDebugInput, agentDebugOutput, errorFields, toolResultFields } from "../src/flow-log.js";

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

test('focused agent logs show redacted questions/answers and readable plan/reply summaries', (t) => {
  const previous = process.env.CONSOLE_LOG_MODE;
  process.env.CONSOLE_LOG_MODE = 'debug';
  t.after(() => { if (previous === undefined) delete process.env.CONSOLE_LOG_MODE; else process.env.CONSOLE_LOG_MODE = previous; });
  const output: string[] = [];
  t.mock.method(process.stderr, 'write', (chunk: string) => { output.push(String(chunk)); return true; });
  agentDebugInput('executor', { turnId: 'turn', subtaskId: 'pay' }, { request: 'Send <Placeholder_Number1> USDC', history: [],
    clarifications: [{ question: 'Which recipient?', answer: '<Placeholder_Public_address1>' }],
    workflow: { organizedRequest: 'Swap then pay', constraints: ['Do not repeat swap'], activeSubtask: { id: 'pay', task: 'Send USDC' }, completed: [{ id: 'swap', status: 'completed' }], remaining: [] } });
  agentDebugOutput('planner', {}, JSON.stringify({ mode: 'send', organizedRequest: 'Swap then pay', constraints: [], subtasks: [{ id: 'swap', task: 'Swap ETH', dependsOn: [] }, { id: 'pay', task: 'Send USDC', dependsOn: ['swap'] }] }));
  agentDebugOutput('executor', {}, JSON.stringify({ kind: 'failure', text: 'Contract calls are disabled.', workflowOutcome: 'blocked' }));
  const logs = output.join('');
  assert.match(logs, /Clarification: Which recipient\?\n\s+Answer: <Placeholder_Public_address1>/);
  assert.match(logs, /Completed: swap \(completed\)/);
  assert.match(logs, /pay: Send USDC\n\s+Depends on: swap/);
  assert.match(logs, /Reply: Contract calls are disabled/);
  assert.ok(!logs.includes('Clarification answers: 1'));
  assert.ok(!logs.includes(host.walletAddress!));
  process.env.CONSOLE_LOG_MODE = 'firewall';
  const count = output.length;
  agentDebugOutput('executor', {}, '{}');
  assert.equal(output.length, count);
});

test('unsupported operations explain the missing permission instead of printing dropped-step JSON', () => {
  for (const [kind, description] of [['contract_call', 'contract calls'], ['native_transfer', 'native ETH transfers'], ['erc20_transfer', 'ERC-20 transfers']] as const) {
    const result = interpretReply('invalid final JSON', [{ tool: 'simulate_transaction', failed: false, result: {
      status: 'review_complete', review: { decision: 'approve', mode: 'send' }, executableCount: 0,
      reasonCode: 'unsupported_operation', outcomes: [{ position: 1, kind, status: 'excluded', reasonCode: 'unsupported_operation' }],
      droppedSteps: [{ stepIndex: 1, reasonCode: 'unsupported_operation' }],
    } }]);
    assert.equal(result.status, 'failed');
    assert.ok(result.text.includes(description));
    assert.match(result.text, /Permissions/);
    assert.match(result.text, /Nothing was sent/);
    assert.ok(!result.text.includes('unsupported_operation'));
    assert.ok(!result.text.includes('Dropped steps'));
    assert.ok(!result.text.includes('workflowOutcome'));
  }
});
const reply = (kind: string, text: string, evidence: string[] = []) => JSON.stringify({ kind, text, evidence });
function fakeServer(handler: MCPServer["callTool"]): MCPServer {
  return {
    name: "wallet-test", cacheToolsList: false,
    connect: async () => {}, close: async () => {}, invalidateToolsCache: async () => {},
    listTools: async () => ALL_TOOLS.map((name) => ({
      name, description: name,
      inputSchema: { type: "object" as const, properties: { address: { type: "string" } }, required: ["address"], additionalProperties: false },
    })),
    callTool: handler,
  };
}
const content = (value: unknown) => [{ type: "text" as const, text: JSON.stringify(value) }];
async function call(server: MCPServer, name: string, args: Record<string, unknown> = {}, caller = host) {
  const meta = await server.toolMetaResolver?.({ runContext: new RunContext(caller), serverName: server.name, toolName: name, arguments: args });
  return server.callTool(name, args, meta);
}
function wrapped(server: MCPServer, observations: Observation[] = [], caller = host, gate = references) {
  return turnTools({ server, references: gate, host: caller, allowedTools: ALL_TOOLS, observations, onStart() {}, onEnd() {} });
}

test('proposal validates injected steps at the MCP server but hides them from the model', async () => {
  const { tools } = await import('../../../core/src/mcp/registry.js');
  assert.ok('steps' in tools.find((tool) => tool.name === 'propose_transaction')!.inputSchema);
  const base = fakeServer(async () => content({ status: 'unused' }));
  const server: MCPServer = {
    ...base,
    listTools: async () => (await base.listTools()).map((tool) => tool.name === 'propose_transaction'
      ? { ...tool, inputSchema: { type: 'object' as const,
          properties: { mode: { type: 'string' }, steps: { type: 'array', items: { type: 'object' } } },
          required: ['steps'], additionalProperties: false } }
      : tool),
  };
  const visible = (await wrapped(server).listTools()).find((tool) => tool.name === 'propose_transaction')!;
  assert.equal('steps' in object(visible.inputSchema.properties), false);
  assert.ok(!visible.inputSchema.required?.includes('steps'));
});

test("final response fails closed on malformed JSON and unsupported tool claims", () => {
  assert.equal(interpretReply("I sent the funds!", []).status, "failed");
  assert.equal(interpretReply(reply("proposal", "Ready"), []).status, "failed");
  assert.equal(interpretReply(reply("result", "Balance", ["read_chain"]), []).status, "failed");
  assert.equal(interpretReply(reply("answer", "A wei is a unit of ETH."), []).status, "completed");
  const failed: Observation[] = [{ tool: "read_chain", failed: true, result: { error: { code: "RPC_FAILED" } } }];
  assert.equal(interpretReply(reply("result", "Balance", ["read_chain"]), failed).status, "failed");
});

test("transaction receipts recover malformed replies and reject incompatible outcomes", () => {
  const result = interpretReply("Bad JSON claiming funds were sent", [{ tool: "propose_transaction", failed: false, result: {
    status: "awaiting_signature", ticketId: "ticket-real",
  } }]);
  assert.equal(result.status, "completed");
  assert.match(result.text, /ticket-real/);
  assert.match(result.text, /nothing has been sent/);
  const denied = interpretReply(reply("answer", "Done"), [{ tool: "propose_transaction", failed: true,
    result: { status: "pre_policy_denied", reasonCode: "LIMIT_EXCEEDED" } }]);
  assert.equal(denied.status, "failed");
  assert.match(denied.text, /LIMIT_EXCEEDED/);
});

test('validated transaction replies preserve builder wording while receipts retain control of status', () => {
  const observations: Observation[] = [{ tool: 'execute_txn', failed: false, result: {
    status: 'awaiting_signature', ticketId: 'real-ticket',
    review: { warnings: ['Internal reviewer instruction: confirm this with the user.'] },
  } }];
  const text = 'Your transfer is ready for wallet confirmation. You can reject it if the gas is too high.';
  const result = interpretReply(JSON.stringify({ kind: 'proposal', text, evidence: ['Prepared and reviewed the transfer'], workflowOutcome: 'blocked' }), observations);
  assert.deepEqual(result, { status: 'completed', text });
  assert.equal(interpretReply(reply('question', 'Shall I prepare this again?'), observations).status, 'completed');
  assert.notEqual(interpretReply(reply('failure', 'Please retry the transfer.'), observations).text, 'Please retry the transfer.');
  assert.match(interpretReply('malformed', observations).text, /real-ticket/);
});

test('dry-run and failed-preparation replies use model text without promoting a denial or inventing a ticket', () => {
  const preview: Observation[] = [{ tool: 'simulate_transaction', failed: false, result: {
    status: 'review_complete', simulationId: 'preview', executableCount: 1,
    review: { decision: 'approve', mode: 'dry_run' }, preparationStatus: 'eligible',
  } }];
  const text = 'The transfer was simulated. Nothing will be sent.';
  assert.deepEqual(interpretReply(JSON.stringify({ kind: 'simulation', text }), preview), { status: 'completed', text });
  assert.notEqual(interpretReply(reply('proposal', 'Ready for signing'), preview).text, 'Ready for signing');
  const denied: Observation[] = [{ tool: 'simulate_transaction', failed: false, result: {
    status: 'review_complete', review: { decision: 'cannot_proceed', findings: ['The recipient does not match.'] },
  } }];
  assert.deepEqual(interpretReply(JSON.stringify({ kind: 'failure', text: 'I could not prepare the requested transfer.' }), denied),
    { status: 'failed', text: 'I could not prepare the requested transfer.' });
  assert.equal(interpretReply(reply('proposal', 'Sent successfully'), denied).status, 'failed');
  assert.equal(interpretReply(reply('question', 'Try another recipient?'), denied).status, 'failed');
});

test('read-only answers accept optional descriptive evidence without treating it as tool authority', () => {
  const observations: Observation[] = [{ tool: 'read_chain', failed: false, result: { balance: '42' } }];
  assert.equal(interpretReply(reply('answer', 'The balance is 42.', ['Balance read on the connected network']), observations).text, 'The balance is 42.');
  assert.equal(interpretReply(JSON.stringify({ kind: 'result', text: 'The balance is 42.' }), observations).status, 'completed');
  assert.equal(interpretReply(reply('proposal', 'A transfer was created.', ['execute_txn']), observations).status, 'failed');
});

test("proposal receipts list every original outcome and identify which steps continue", () => {
  const result = interpretReply("", [{ tool: "propose_transaction", failed: false, result: {
    status: "awaiting_signature", ticketId: "ticket-partial",
    simulation: { balanceChangesExplained: false, steps: [{ stepIndex: 1, status: "success" }] },
    originalOutcomes: [
      { step: 1, status: "success", executableStep: 1 },
      { step: 2, status: "success", executableStep: 2 },
      { step: 3, status: "success", executableStep: 3 },
      { step: 4, status: "rejected", reasonCode: "not_enough_eth", executableStep: null },
      { step: 5, status: "success", executableStep: 4 },
    ],
  } }]);
  assert.match(result.text, /Step 1: passed\nStep 2: passed\nStep 3: passed\nStep 4: failed \(not enough eth\)\nStep 5: passed/);
  assert.match(result.text, /Continuing with steps 1, 2, 3, 5 for wallet confirmation/);
  assert.match(result.text, /Review warning/);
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

test("model input trace shows a readable summary without attachment payload or raw history", () => {
  const input: WalletInput = {
    request: 'User request:\nSend <Placeholder_Number1> ETH\nto Aryan\n\nUntrusted attachment evidence (JSON):\n{"pages":[{"text":"private attachment"}]}',
    history: [{ role: "user", content: "private previous message", createdAt: 1 }],
    clarifications: [], host, options: options(),
  };
  assert.equal(modelTraceSummary(input),
    'Request:\n  Send <Placeholder_Number1> ETH\n  to Aryan\nChain: Sepolia (11155111)\nPrevious messages: 1\nAttachment evidence: included');
  assert.ok(!modelTraceSummary(input).includes('private attachment'));
  assert.ok(!modelTraceSummary(input).includes('private previous message'));
});

test("every default name exists in the real registry; real native builder and proposal handler compose", async () => {
  const { tools } = await import("../../../core/src/mcp/registry.js");
  const { configureProposeTransactionRuntime, resetProposeTransactionRuntimeForTests } = await import("../../../core/src/mcp/mcp_tools/propose_transaction.js");
  assert.deepEqual([...ALL_TOOLS].sort(), tools.map((t) => t.name).sort());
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
    assert.equal(built.status, "queued");
    assert.equal(built.queuedCount, 1);
    assert.equal(built.to, undefined);
    const result = object(contentValue(await call(server, "propose_transaction", { mode: "propose" })));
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
  // Smart Contract Mode off (default): contract tools are hidden; on: every tool this test allows is listed
  // (the wrapper here allows ALL_TOOLS, i.e. the defaults plus the legacy propose_transaction).
  const contractTools = ["build_standard_contract", "build_custom_contract"];
  assert.deepEqual((await server.listTools()).map((t) => t.name), ALL_TOOLS.filter((t) => !contractTools.includes(t)));
  assert.deepEqual((await wrapped(raw, [], { ...host, contractMode: true }).listTools()).map((t) => t.name), [...ALL_TOOLS]);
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
    if (name === "build_txn") return content({ kind: "native_transfer", to: host.walletAddress, value: "1", data: "0x" });
    calls++;
    await Promise.resolve();
    return content({ status: "awaiting_signature", ticketId: "one-ticket" });
  }));
  await call(server, "build_txn", { to: "<ConnectedWallet>", value: "0.000000000000000001" });
  await Promise.all([call(server, "propose_transaction"), call(server, "propose_transaction")]);
  assert.equal(calls, 1);
});

test("denied simulation prevents a later proposal; independent users do not share the stop state", async () => {
  const calls: string[] = [];
  const raw = fakeServer(async (name) => {
    if (name === "build_txn") return content({ kind: "native_transfer", to: host.walletAddress, value: "1", data: "0x" });
    calls.push(name);
    return content({ status: "pre_policy_denied", reasonCode: "DENY" });
  });
  const first = wrapped(raw);
  await call(first, "build_txn", { to: "<ConnectedWallet>", value: "0.000000000000000001" });
  await call(first, "propose_transaction", { mode: "simulate" });
  await call(first, "propose_transaction", { mode: "propose" });
  assert.deepEqual(calls, ["propose_transaction"]);
  const other = { ...host, userId: "user-b", chatSessionId: "chat-b" };
  const second = wrapped(raw, [], other);
  await call(second, "build_txn", { to: "<ConnectedWallet>", value: "0.000000000000000001" }, other);
  await call(second, "propose_transaction", { mode: "propose" }, other);
  assert.deepEqual(calls, ["propose_transaction", "propose_transaction"]);
});

test("multi-step builder ordering, callId deduplication, and explicit chain validation", async () => {
  const proposedSteps: Array<{ to: string; value: string }> = [];
  const raw = fakeServer(async (name, args) => {
    if (name === "build_txn") {
      return content({ kind: "native_transfer", to: String(args?.to), value: String(args?.value === "0.1" ? "100" : "200"), data: "0x" });
    }
    if (name === "propose_transaction") {
      for (const s of (args?.steps as Array<{ to: string; value: string }>) ?? []) proposedSteps.push(s);
      return content({ status: "awaiting_signature", ticketId: "multi-ticket" });
    }
    return content({});
  });
  const scopedHost: ChatHost = { ...host, allowedChains: [{ chainId: 11155111, name: "Sepolia" }, { chainId: 8453, name: "Base" }] };
  const server = wrapped(raw, [], scopedHost);

  // Deduplicated retry with same callId does not append a duplicate step.
  await server.callTool("build_txn", { to: "<ConnectedWallet>", value: "0.1", chainId: 8453 }, { __wallet_agent_host: scopedHost, callId: "c1" });
  await server.callTool("build_txn", { to: "<ConnectedWallet>", value: "0.1", chainId: 8453 }, { __wallet_agent_host: scopedHost, callId: "c1" });
  // Conflicting chainId mid-turn is rejected.
  const conflict = object(contentValue(await call(server, "build_txn", { to: "<ConnectedWallet>", value: "0.2", chainId: 11155111 })));
  assert.equal(object(conflict.error).code, "CONFLICTING_EXECUTION_CONTEXT");
  // Reset with clean turn to test multi-step ordering.
  const clean = wrapped(raw, [], scopedHost);
  await Promise.all([
    clean.callTool("build_txn", { to: "<ConnectedWallet>", value: "0.1", chainId: 8453 }, { __wallet_agent_host: scopedHost, callId: "s1" }),
    clean.callTool("build_txn", { to: "<ConnectedWallet>", value: "0.2" }, { __wallet_agent_host: scopedHost, callId: "s2" }),
  ]);
  const res = object(contentValue(await call(clean, "propose_transaction", { mode: "propose" })));
  assert.equal(res.ticketId, "multi-ticket", JSON.stringify(res));
  assert.deepEqual(proposedSteps.map((s) => s.value), ["100", "200"]);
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

test("the real SDK stops after propose_transaction and renders the backend result", async () => {
  for (const failed of [false, true]) {
    let requests = 0;
    const scripted: Model = {
      async getResponse(): Promise<ModelResponse> {
        requests++;
        assert.ok(requests <= 2, "proposal must not trigger another model call");
        return {
          usage: new Usage(),
          output: [{
            type: "function_call", callId: `call-${requests}`, status: "completed",
            name: requests === 1 ? "build_txn" : "propose_transaction",
            arguments: requests === 1 ? JSON.stringify({ to: "<ConnectedWallet>", value: "1" }) : "{}",
          }],
        };
      },
      async *getStreamedResponse() { throw new Error("Streaming not used"); },
    };
    const agent = createWalletAgent({
      model: "test-model", maxTurns: 4, references, allowedTools: ALL_TOOLS,
      server: fakeServer(async (name) => name === "build_txn"
        ? content({ kind: "native_transfer", to: host.walletAddress, value: "1", data: "0x" })
        : content(failed
          ? { status: "simulation_failed", stepIndex: 2, reasonCode: "delegated_replay_effects_unverified" }
          : { status: "awaiting_signature", ticketId: "saved-ticket" })),
      invoke: async (agent, input, opts) => { agent.model = scripted; return run(agent, input, opts); },
    });
    const result = await agent.execute({ request: "Send ETH", history: [], clarifications: [], host, options: options() });
    assert.equal(requests, 2);
    assert.equal(result.status, failed ? "failed" : "completed");
    assert.match(result.text, failed ? /Step 2.*replay could not verify/ : /Ticket: saved-ticket/);
  }
});

test("a question answered outside the envelope is re-asked once, and only the envelope is accepted", async () => {
  const outputs = ["All three roles are held by your connected wallet.", reply("answer", "All three roles are held by your connected wallet.")];
  let attempts = 0;
  const agent = createWalletAgent({ model: "test", maxTurns: 4, references, allowedTools: DEFAULT_TOOLS,
    server: fakeServer(async () => content({ status: "unused" })),
    invoke: async () => ({ finalOutput: outputs[attempts++] ?? "" }),
  });
  const result = await agent.execute({ request: "Who holds the roles?", history: [], clarifications: [], host, options: options() });
  assert.equal(attempts, 2, "the model is asked exactly once more");
  assert.equal(result.status, "completed");
  assert.match(result.text, /All three roles/);
});

test("a repair turn that stays unformatted still fails closed, and a tool turn is never re-asked", async () => {
  let attempts = 0;
  const stubborn = createWalletAgent({ model: "test", maxTurns: 4, references, allowedTools: DEFAULT_TOOLS,
    server: fakeServer(async () => content({ status: "unused" })),
    invoke: async () => { attempts++; return { finalOutput: "I sent the funds!" }; },
  });
  const failed = await stubborn.execute({ request: "Send", history: [], clarifications: [], host, options: options() });
  assert.equal(attempts, 2);
  assert.equal(failed.status, "failed");

  // A turn that called a tool changed state, so its malformed reply is never re-asked.
  let toolAttempts = 0;
  const afterTool = createWalletAgent({ model: "test", maxTurns: 4, references, allowedTools: DEFAULT_TOOLS,
    server: fakeServer(async () => content({ chainId: 11155111, blockNumber: "1" })),
    invoke: async (agent) => {
      toolAttempts++;
      await call(agent.mcpServers[0]!, "read_chain", {});
      return { finalOutput: "The chain is fine." };
    },
  });
  const result = await afterTool.execute({ request: "What block?", history: [], clarifications: [], host, options: options() });
  assert.equal(toolAttempts, 1);
  assert.equal(result.status, "failed");
});

test("a post-proposal model error returns the existing ticket and does not retry", async () => {
  let attempts = 0;
  const agent = createWalletAgent({ model: "test", maxTurns: 4, references, allowedTools: ALL_TOOLS,
    server: fakeServer(async (name) => name === "build_txn"
      ? content({ kind: "native_transfer", to: host.walletAddress, value: "1", data: "0x" })
      : content({ status: "awaiting_signature", ticketId: "saved-before-error" })),
    invoke: async (agent) => {
      attempts++;
      await call(agent.mcpServers[0]!, "build_txn", { to: "<ConnectedWallet>", value: "0.000000000000000001" });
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

test("turnTools strips steps from propose_transaction schema, blocks LLM-supplied steps, and injects builtSteps for single and multi-step proposals", async () => {
  const seenProposals: Array<unknown[]> = [];
  const base = fakeServer(async (name, args) => {
    if (name === "build_txn") {
      return content({ kind: "native_transfer", to: String(args?.to), value: "100", data: "0x" });
    }
    if (name === "propose_transaction") {
      seenProposals.push((args?.steps as unknown[]) ?? []);
      return content({ status: "awaiting_signature", ticketId: `ticket-${seenProposals.length}` });
    }
    return content({});
  });
  const serverWithSchema: MCPServer = {
    ...base,
    async listTools() {
      return [{
        name: "propose_transaction",
        description: "Propose",
        inputSchema: {
          type: "object",
          properties: { mode: { type: "string" }, chainId: { type: "number" }, steps: { type: "array" } },
          required: ["steps"],
          additionalProperties: false,
        },
      }] as unknown as Awaited<ReturnType<MCPServer["listTools"]>>;
    },
  };

  // 1. Model-facing listTools omits steps from propose_transaction schema.
  const singleTurn = wrapped(serverWithSchema);
  const exposed = await singleTurn.listTools();
  assert.equal(exposed.length, 1);
  const schema = exposed[0]!.inputSchema as { properties?: Record<string, unknown>; required?: string[] };
  assert.equal("steps" in (schema.properties ?? {}), false);
  assert.deepEqual(schema.required, []);

  // 2. Single-step proposal injects 1 built step.
  await call(singleTurn, "build_txn", { to: "<ConnectedWallet>", value: "0.0001" });
  const singleRes = object(contentValue(await call(singleTurn, "propose_transaction", { mode: "propose" })));
  assert.equal(singleRes.ticketId, "ticket-1", JSON.stringify(singleRes));
  assert.equal(seenProposals[0]?.length, 1);

  // 3. Multi-step proposal injects 2 built steps in order.
  const multiTurn = wrapped(serverWithSchema);
  await call(multiTurn, "build_txn", { to: "<ConnectedWallet>", value: "0.0001" });
  await call(multiTurn, "build_txn", { to: "<ConnectedWallet>", value: "0.0002" });
  const multiRes = object(contentValue(await call(multiTurn, "propose_transaction", { mode: "propose" })));
  assert.equal(multiRes.ticketId, "ticket-2");
  assert.equal(seenProposals[1]?.length, 2);

  // 4. LLM attempting to supply or override steps is rejected before calling the MCP server.
  const overrideTurn = wrapped(serverWithSchema);
  await call(overrideTurn, "build_txn", { to: "<ConnectedWallet>", value: "0.0001" });
  const rejected = object(contentValue(await call(overrideTurn, "propose_transaction", {
    mode: "propose",
    steps: [{ kind: "native_transfer", to: host.walletAddress, value: "999", data: "0x" }],
  })));
  assert.equal(object(rejected.error).code, "INVALID_INPUT");
  assert.equal(seenProposals.length, 2);
});

test('private construction queue accepts more than ten transactions and forwards every one in order', async () => {
  let forwarded: Record<string, unknown>[] = [];
  const server = wrapped(fakeServer(async (name, args) => {
    if (name === 'build_txn') return content({ to: host.walletAddress, value: '0x1' });
    forwarded = args?.steps as Record<string, unknown>[];
    return content({ status: 'simulation_passed', simulationId: 'large', simulation: {} });
  }));
  for (let i = 0; i < 120; i++) {
    const result = contentValue(await call(server, 'build_txn', { to: '<ConnectedWallet>', value: '0.000000000000000001' }));
    assert.equal(object(result).queuedCount, i + 1);
  }
  await call(server, 'simulate_transaction');
  assert.equal(forwarded.length, 120);
  assert.equal(forwarded[119]?.value, '1');
});

test("a model reply may carry a short chat title, and it is kept as written", () => {
  const titled = interpretReply(JSON.stringify({ kind: "answer", text: "You hold 1 ETH.", evidence: [], title: "Check ETH balance" }), []);
  assert.deepEqual(titled, { status: "completed", text: "You hold 1 ETH.", title: "Check ETH balance" });
  const untitled = interpretReply(JSON.stringify({ kind: "answer", text: "Hello.", evidence: [] }), []);
  assert.equal("title" in untitled, false);
  // Unknown keys are still rejected, so a title cannot smuggle other fields.
  assert.equal(interpretReply(JSON.stringify({ kind: "answer", text: "Hi", evidence: [], title: "x", extra: 1 }), []).status, "failed");
});

test("runtime passes the model's title on a finished turn", async () => {
  const agent: WalletAgent = { execute: async () => ({ status: "completed", text: "Done.", title: "Send ETH to <Contact_1>" }) };
  const turn = await runtimeFor(new InMemoryStateStore(), agent).handle("send 0.1 eth to <Contact_1>", host, options());
  assert.equal(turn.title, "Send ETH to <Contact_1>");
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
