// Checks that need no OpenAI key: MCP connection + allowlist, and the stores.
import assert from "node:assert/strict";
import { getAllMcpTools, Agent, RunContext } from "@openai/agents";
import { loadConfig } from "../src/config.js";
import { StdioToolProvider } from "../src/adapters/stdio-tool-provider.js";

const config = loadConfig();
const ALLOWED = [...config.mcp.allowedTools].sort();
// Tools the real server offers that must never reach the model.
const FORBIDDEN = ["build_txn", "build_smart_txn", "resolve", "reference_calculator", "extract"];
assert.ok(FORBIDDEN.every((t) => !ALLOWED.includes(t)), "a write tool is on the allowlist");
const provider = new StdioToolProvider(config.mcp);
await provider.connect();
try {
  // 1. Discovery only shows allowlisted tools.
  const listed = (await provider.listTools()).map((t) => t.name);
  assert.deepEqual([...listed].sort(), ALLOWED);

  // 2. What the SDK actually hands the model (toolFilter applied) excludes 'transfer'.
  const agent = new Agent({ name: "probe", mcpServers: provider.servers() });
  const sdkTools = await getAllMcpTools({ mcpServers: provider.servers(), runContext: new RunContext({}), agent });
  assert.deepEqual(sdkTools.map((t) => t.name).sort(), ALLOWED);
  const everything = (await provider.servers()[0]!.listTools()).map((t) => t.name);
  assert.ok(FORBIDDEN.every((t) => everything.includes(t)), "server should still offer the write tools (filter test)");

  // 3. A real read over stdio (public RPC from core/.env): balance of a well-known public address.
  const raw = await provider.servers()[0]!.callTool("read_chain", {
    operation: "account_read", chain_id: 1, address: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045",
  });
  console.error("[offline] read_chain ->", JSON.stringify(raw).slice(0, 300));
  console.error("[offline] step2 MCP + allowlist OK");
} finally {
  await provider.close();
}

// ---- Orchestrator + stores with stub agents (no LLM) ----------------------------
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { Orchestrator } from "../src/orchestrator.js";
import { InMemoryStateStore } from "../src/adapters/in-memory-store.js";
import { LocalSqliteStore } from "../src/adapters/local-sqlite-store.js";
import { validatePlan } from "../src/agent/planner.js";
import type { Plan, StateStore, ChatMessage } from "../src/ports/state-store.js";

const seenHistory: ChatMessage[][] = [];
const contexts: (string | null)[] = [];
const plans: Record<string, Plan> = {
  hi: { goal: "greet", direct_answer: "Hello!", steps: [] },
  two: {
    goal: "compare",
    direct_answer: null,
    steps: [
      { id: "s1", task: "balance A", depends_on: [], expected_output: "wei" },
      { id: "s2", task: "compare with B", depends_on: ["s1"], expected_output: "text" },
    ],
  },
  fail: {
    goal: "fail",
    direct_answer: null,
    steps: [
      { id: "s1", task: "FAIL here", depends_on: [], expected_output: "x" },
      { id: "s2", task: "never runs", depends_on: ["s1"], expected_output: "x" },
    ],
  },
};
function makeOrchestrator(store: StateStore) {
  return new Orchestrator({
    store,
    historyLimit: 10,
    planner: { plan: async (req, hist) => (seenHistory.push(hist), plans[req]!) },
    executor: {
      execute: async (task, ctx) => {
        contexts.push(ctx);
        return task.startsWith("FAIL")
          ? { status: "failed", output: null, error: "tool error" }
          : { status: "success", output: `done(${task})`, error: null };
      },
    },
    answerer: { answer: async (_r, summary) => `ANSWER:${summary.length}` },
  });
}

// in-memory
{
  const o = makeOrchestrator(new InMemoryStateStore());
  assert.equal((await o.handle("m", "hi")).answer, "Hello!");
  const t = await o.handle("m", "two");
  assert.equal(t.status, "completed");
  assert.equal(contexts[0], null);
  assert.match(contexts[1]!, /\[s1\] balance A\n→ done\(balance A\)/); // s2 got s1's result
  const f = await o.handle("m", "fail");
  assert.equal(f.status, "failed");
  assert.equal(contexts.length, 3); // stopped after s1 failed
  assert.equal(seenHistory[2]!.length, 4); // 2 prior turns loaded (user+assistant each)
  console.error("[offline] step4 orchestrator (memory) OK");
}

// validatePlan
assert.throws(() => validatePlan({ goal: "", direct_answer: null, steps: [{ id: "a", task: "", depends_on: ["b"], expected_output: "" }] }, 5));
assert.throws(() => validatePlan({ goal: "", direct_answer: null, steps: [] }, 5));

// sqlite + "restart"
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-test-"));
  const file = path.join(dir, "agent.db");
  let store = new LocalSqliteStore(file);
  await makeOrchestrator(store).handle("sx", "two");
  await makeOrchestrator(store).handle("sx", "fail");
  store.close();

  store = new LocalSqliteStore(file); // simulate app restart
  const hist = store.loadRecentMessages("sx", 10);
  assert.deepEqual(hist.map((m) => m.role), ["user", "assistant", "user", "assistant"]);
  assert.ok(hist.every((m) => !m.content.includes("done(balance A)") || m.role === "assistant"));
  store.close();

  const db = new Database(file, { readonly: true });
  assert.equal(db.pragma("journal_mode", { simple: true }), "wal");
  const steps = db.prepare("SELECT step_id, status, typeof(started_at) t FROM agent_steps ORDER BY rowid").all() as any[];
  assert.deepEqual(steps.map((s) => s.status), ["success", "success", "failed", "skipped"]);
  assert.equal(steps[0].t, "integer");
  const runs = db.prepare("SELECT status, json_valid(plan_json) j FROM agent_runs ORDER BY started_at").all() as any[];
  assert.deepEqual(runs.map((r) => [r.status, r.j]), [["completed", 1], ["failed", 1]]);
  db.close();
  fs.rmSync(dir, { recursive: true });
  console.error("[offline] step5 sqlite persistence + restart OK");
}

// ---- core-db store (encrypted app.db helpers) on a temp file with a throwaway key ----
import crypto from "node:crypto";
import { CoreDbStateStore } from "../src/adapters/core-db-store.js";
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-coredb-"));
  const dbPath = path.join(dir, "app.db");
  const key = crypto.randomBytes(32);
  const testOverrides = { dbPath, keyProvider: { getOrCreateKey: () => Buffer.from(key) } }; // core wipes the buffer after use
  const coreRoot = config.store.coreRoot;

  let store = new CoreDbStateStore({ coreRoot, testOverrides });
  await makeOrchestrator(store).handle("cx", "two");
  await makeOrchestrator(store).handle("cx", "fail");
  store.close();

  // Encrypted on disk: no plain SQLite header, and the chat text is not readable.
  const bytes = fs.readFileSync(dbPath);
  assert.notEqual(bytes.subarray(0, 15).toString("latin1"), "SQLite format 3");
  assert.equal(bytes.includes(Buffer.from("balance A")), false);

  store = new CoreDbStateStore({ coreRoot, testOverrides }); // restart
  assert.deepEqual(store.loadRecentMessages("cx", 10).map((m) => m.role), ["user", "assistant", "user", "assistant"]);
  const { query } = await import("../../../core/src/db/index.js");
  assert.deepEqual(query<{ status: string }>("SELECT status FROM agent_steps ORDER BY rowid").map((r) => r.status),
    ["success", "success", "failed", "skipped"]);
  assert.deepEqual(query<{ version: number }>("SELECT version FROM schema_migrations ORDER BY version").map((r) => r.version), [1, 2, 3]);
  store.close();
  fs.rmSync(dir, { recursive: true });
  console.error("[offline] core-db store (encrypted) persistence + restart OK");
}
