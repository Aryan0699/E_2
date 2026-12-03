import assert from "node:assert/strict";
import { test } from "node:test";
import http from "node:http";
import { Agent, user, type MCPServer } from "@openai/agents";
import { configureRunnerPool, ModelKeyError, modelNameFor, modelSettingsFor, resetRunnerPoolForTests, runForHost } from "../src/adapters/runner-pool.js";

/** A local OpenAI-compatible endpoint that refuses every key, recording the Authorization header it saw. */
async function refusingServer(): Promise<{ url: string; seen: string[]; paths: string[]; bodies: Record<string, unknown>[]; close: () => Promise<void> }> {
  const seen: string[] = [];
  const paths: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const server = http.createServer(async (req, res) => {
    seen.push(String(req.headers.authorization ?? ""));
    paths.push(String(req.url));
    let raw = "";
    for await (const chunk of req) raw += chunk;
    try { bodies.push(JSON.parse(raw)); } catch { bodies.push({}); }
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Incorrect API key provided: sk-us****cret", type: "invalid_request_error" } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}/v1`, seen, paths, bodies, close: () => new Promise((r) => server.close(() => r())) };
}

const options = (userId: string) => ({ maxTurns: 1, signal: new AbortController().signal, context: { userId } });

test("a user's own key is used for their calls, and a refusal becomes a fixed message without the provider's text", async (t) => {
  const srv = await refusingServer();
  t.after(async () => { resetRunnerPoolForTests(); await srv.close(); });
  configureRunnerPool({
    defaultApi: "responses",
    lookup: (userId) => userId === "alice" ? { apiKey: "sk-user-secret", baseURL: srv.url, model: "local-model", api: "chat_completions" } : null,
  });
  const agent = new Agent({ name: "probe", instructions: "reply ok" });
  await assert.rejects(runForHost(agent, [user("hi")], options("alice")), (error: unknown) => {
    assert.ok(error instanceof ModelKeyError);
    assert.equal(error.code, "MODEL_KEY_REJECTED");
    assert.ok(!error.message.includes("sk-"), "provider text (with a key fragment) is not passed on");
    return true;
  });
  assert.deepEqual(srv.seen, ["Bearer sk-user-secret"]);
});

test("without a server key, users who have none get a clear 'add your key' error", async (t) => {
  t.after(resetRunnerPoolForTests);
  configureRunnerPool({ defaultApi: "responses", serverKey: false, lookup: () => null });
  await assert.rejects(runForHost(new Agent({ name: "probe" }), [user("hi")], options("bob")), { code: "MODEL_KEY_MISSING" });
});

test("a user's model name is what gets sent, without GPT-5-only settings (xAI/Grok rejects 'verbosity')", async (t) => {
  const srv = await refusingServer();
  t.after(async () => { resetRunnerPoolForTests(); await srv.close(); });
  configureRunnerPool({ defaultApi: "responses", lookup: (u) => u === "alice" ? { apiKey: "xai-key-123456", baseURL: srv.url, model: "grok-4", api: "chat_completions" } : null });
  assert.equal(modelNameFor({ userId: "alice" }, "gpt-5-mini"), "grok-4");
  assert.equal(modelNameFor({ userId: "bob" }, "gpt-5-mini"), "gpt-5-mini");
  const agent = new Agent({ name: "probe", model: modelNameFor({ userId: "alice" }, "gpt-5-mini"), instructions: "reply ok" });
  await assert.rejects(runForHost(agent, [user("hi")], options("alice")), { code: "MODEL_KEY_REJECTED" });
  const body = srv.bodies[0]!;
  assert.equal(body["model"], "grok-4");
  assert.equal(body["verbosity"], undefined);
  assert.equal(body["reasoning_effort"], undefined);
});

test("gpt-5-mini on a custom Chat Completions endpoint omits GPT-5-only settings", async (t) => {
  const srv = await refusingServer();
  t.after(async () => { resetRunnerPoolForTests(); await srv.close(); });
  configureRunnerPool({ defaultApi: "responses", lookup: (u) => u === "alice" ? { apiKey: "gsk-key-123456", baseURL: srv.url, model: "gpt-5-mini", api: "chat_completions" } : null });
  const modelSettings = modelSettingsFor({ userId: "alice" });
  assert.deepEqual(modelSettings, { reasoning: { effort: undefined }, text: { verbosity: undefined } });
  assert.equal(modelSettingsFor({ userId: "bob" }), undefined);
  const agent = new Agent({ name: "probe", model: modelNameFor({ userId: "alice" }, "gpt-5-mini"), ...(modelSettings ? { modelSettings } : {}), instructions: "reply ok" });
  await assert.rejects(runForHost(agent, [user("hi")], options("alice")), { code: "MODEL_KEY_REJECTED" });
  const body = srv.bodies[0]!;
  assert.equal(body["model"], "gpt-5-mini");
  assert.equal(body["verbosity"], undefined);
  assert.equal(body["reasoning_effort"], undefined);
});

test("gpt-6-luna on a custom Chat Completions endpoint strips reasoning and verbosity for function tools", async (t) => {
  const srv = await refusingServer();
  t.after(async () => { resetRunnerPoolForTests(); await srv.close(); });
  configureRunnerPool({ defaultApi: "responses", lookup: () => ({ apiKey: "custom-key", baseURL: srv.url, model: "gpt-6-luna", api: "chat_completions" }) });
  const host = { userId: "alice" };
  const modelSettings = modelSettingsFor(host);
  const calculator: MCPServer = {
    name: "probe-tools", cacheToolsList: false,
    connect: async () => {}, close: async () => {}, invalidateToolsCache: async () => {},
    listTools: async () => [{ name: "probe_tool", description: "A test tool", inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false } }],
    callTool: async () => [{ type: "text", text: "ok" }],
  };
  const agent = new Agent({ name: "probe", model: modelNameFor(host, "fallback"), ...(modelSettings ? { modelSettings } : {}), mcpServers: [calculator] });
  await assert.rejects(runForHost(agent, [user("hi")], options("alice")), { code: "MODEL_KEY_REJECTED" });
  assert.equal(srv.bodies[0]?.["model"], "gpt-6-luna");
  assert.equal(srv.bodies[0]?.["reasoning_effort"], undefined);
  assert.equal(srv.bodies[0]?.["verbosity"], undefined);
  assert.ok(Array.isArray(srv.bodies[0]?.["tools"]));
});

test("server Chat Completions strips reasoning and verbosity without model-specific exceptions", () => {
  configureRunnerPool({ defaultApi: "chat_completions" });
  assert.deepEqual(modelSettingsFor({}), { reasoning: { effort: undefined }, text: { verbosity: undefined } });
  resetRunnerPoolForTests();
});

test("an OpenAI key without a model does not inherit the server provider's model", () => {
  configureRunnerPool({ defaultApi: "responses", lookup: () => ({ apiKey: "openai-key", api: "responses" }) });
  assert.equal(modelNameFor({ userId: "alice" }, "openai/gpt-oss-20b"), "gpt-5-mini");
  resetRunnerPoolForTests();
});

test("a saved custom Responses endpoint uses /responses when selected", async (t) => {
  const srv = await refusingServer();
  t.after(async () => { resetRunnerPoolForTests(); await srv.close(); });
  configureRunnerPool({ defaultApi: "chat_completions", lookup: () => ({ apiKey: "custom-key", baseURL: srv.url, model: "gpt-6-luna", api: "responses" }) });
  const host = { userId: "alice" };
  const modelSettings = modelSettingsFor(host);
  assert.equal(modelSettings, undefined);
  const agent = new Agent({ name: "probe", model: modelNameFor(host, "fallback"), ...(modelSettings ? { modelSettings } : {}) });
  await assert.rejects(runForHost(agent, [user("hi")], options("alice")), { code: "MODEL_KEY_REJECTED" });
  assert.deepEqual(srv.paths, ["/v1/responses"]);
});

test("gpt-6-luna on Chat Completions invokes a function tool end-to-end with reasoning_effort and verbosity omitted", async (t) => {
  const paths: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  let turn = 0;
  let toolCalled = false;
  const server = http.createServer(async (req, res) => {
    paths.push(String(req.url));
    let raw = "";
    for await (const chunk of req) raw += chunk;
    bodies.push(JSON.parse(raw) as Record<string, unknown>);
    turn += 1;
    res.writeHead(200, { "content-type": "application/json" });
    if (turn === 1) {
      res.end(JSON.stringify({
        id: "chatcmpl-1", object: "chat.completion", created: 1, model: "gpt-6-luna",
        choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "probe_tool", arguments: "{}" } }] } }],
      }));
    } else {
      res.end(JSON.stringify({
        id: "chatcmpl-2", object: "chat.completion", created: 2, model: "gpt-6-luna",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "done" } }],
      }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  const url = `http://127.0.0.1:${port}/v1`;
  t.after(async () => { resetRunnerPoolForTests(); await new Promise<void>((r) => server.close(() => r())); });

  configureRunnerPool({ defaultApi: "responses", lookup: () => ({ apiKey: "custom-key", baseURL: url, model: "gpt-6-luna", api: "chat_completions" }) });
  const host = { userId: "alice" };
  const modelSettings = modelSettingsFor(host);
  const calculator: MCPServer = {
    name: "probe-tools", cacheToolsList: false,
    connect: async () => {}, close: async () => {}, invalidateToolsCache: async () => {},
    listTools: async () => [{ name: "probe_tool", description: "A test tool", inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false } }],
    callTool: async () => { toolCalled = true; return [{ type: "text", text: "ok" }]; },
  };
  const agent = new Agent({ name: "probe", model: modelNameFor(host, "fallback"), ...(modelSettings ? { modelSettings } : {}), mcpServers: [calculator] });
  const result = await runForHost(agent, [user("hi")], { maxTurns: 4, signal: new AbortController().signal, context: host });
  assert.equal(result.finalOutput, "done");
  assert.equal(toolCalled, true);
  assert.deepEqual(paths, ["/v1/chat/completions", "/v1/chat/completions"]);
  assert.equal(bodies[0]?.["model"], "gpt-6-luna");
  assert.equal("reasoning_effort" in (bodies[0] ?? {}), false);
  assert.equal("verbosity" in (bodies[0] ?? {}), false);
  assert.ok(Array.isArray(bodies[0]?.["tools"]));
});
