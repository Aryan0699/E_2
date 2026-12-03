import assert from "node:assert/strict";
import { test } from "node:test";
import http from "node:http";
import { Agent, user } from "@openai/agents";
import { configureRunnerPool, ModelKeyError, modelNameFor, resetRunnerPoolForTests, runForHost } from "../src/adapters/runner-pool.js";

/** A local OpenAI-compatible endpoint that refuses every key, recording the Authorization header it saw. */
async function refusingServer(): Promise<{ url: string; seen: string[]; bodies: Record<string, unknown>[]; close: () => Promise<void> }> {
  const seen: string[] = [];
  const bodies: Record<string, unknown>[] = [];
  const server = http.createServer(async (req, res) => {
    seen.push(String(req.headers.authorization ?? ""));
    let raw = "";
    for await (const chunk of req) raw += chunk;
    try { bodies.push(JSON.parse(raw)); } catch { bodies.push({}); }
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Incorrect API key provided: sk-us****cret", type: "invalid_request_error" } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return { url: `http://127.0.0.1:${port}/v1`, seen, bodies, close: () => new Promise((r) => server.close(() => r())) };
}

const options = (userId: string) => ({ maxTurns: 1, signal: new AbortController().signal, context: { userId } });

test("a user's own key is used for their calls, and a refusal becomes a fixed message without the provider's text", async (t) => {
  const srv = await refusingServer();
  t.after(async () => { resetRunnerPoolForTests(); await srv.close(); });
  configureRunnerPool({
    defaultApi: "responses",
    lookup: (userId) => userId === "alice" ? { apiKey: "sk-user-secret", baseURL: srv.url, model: "local-model" } : null,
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
  configureRunnerPool({ defaultApi: "responses", lookup: (u) => u === "alice" ? { apiKey: "xai-key-123456", baseURL: srv.url, model: "grok-4" } : null });
  assert.equal(modelNameFor({ userId: "alice" }, "gpt-5-mini"), "grok-4");
  assert.equal(modelNameFor({ userId: "bob" }, "gpt-5-mini"), "gpt-5-mini");
  const agent = new Agent({ name: "probe", model: modelNameFor({ userId: "alice" }, "gpt-5-mini"), instructions: "reply ok" });
  await assert.rejects(runForHost(agent, [user("hi")], options("alice")), { code: "MODEL_KEY_REJECTED" });
  const body = srv.bodies[0]!;
  assert.equal(body["model"], "grok-4");
  assert.equal(body["verbosity"], undefined);
  assert.equal(body["reasoning_effort"], undefined);
});
