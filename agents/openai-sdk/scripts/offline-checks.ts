// Checks that need no OpenAI key: MCP connection + allowlist, and the stores.
import assert from "node:assert/strict";
import { getAllMcpTools, Agent, RunContext } from "@openai/agents";
import { loadConfig } from "../src/config.js";
import { StdioToolProvider } from "../src/adapters/stdio-tool-provider.js";

const config = loadConfig({ ...process.env, MCP_ALLOWED_TOOLS: "read_chain,build_txn,simulate_transaction" });
const ALLOWED = [...config.mcp.allowedTools].sort();
// Tools the real server offers that must never reach the model.
const FORBIDDEN = ["build_smart_txn", "resolve", "reference_calculator", "extract"];
assert.ok(FORBIDDEN.every((t) => !ALLOWED.includes(t)), "a tool outside this fixture's allowlist is enabled");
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
import crypto from "node:crypto";
import Database from "better-sqlite3";
import { Orchestrator, type TurnResult } from "../src/orchestrator.js";
import { InMemoryStateStore } from "../src/adapters/in-memory-store.js";
import { LocalSqliteStore } from "../src/adapters/local-sqlite-store.js";
import { CoreDbStateStore } from "../src/adapters/core-db-store.js";
import { validatePlan, type PlannerInput } from "../src/agent/planner.js";
import type { ExecutorInput, ExecutorResult } from "../src/agent/executor.js";
import type { Clarification, Plan, PlanStep, StateStore } from "../src/ports/state-store.js";

const P = (p: Partial<Plan>): Plan => ({
  goal: "g", direct_answer: null, clarifying_question: null, reply_verdict: null, steps: [], ...p,
});
const S = (id: string, task: string, depends_on: string[] = []): PlanStep => ({ id, task, depends_on, expected_output: "x" });
const ok = (output: string, reply_verdict: ExecutorResult["reply_verdict"] = null): ExecutorResult =>
  ({ status: "success", output, error: null, question: null, reply_verdict });

const FIXED: Record<string, Plan> = {
  hi: P({ direct_answer: "Hello!" }),
  two: P({ steps: [S("s1", "balance A"), S("s2", "compare with B", ["s1"])] }),
  fail: P({ steps: [S("s1", "FAIL here"), S("s2", "never runs", ["s1"])] }),
  "exec-ask": P({ steps: [S("s1", "balance A"), S("s2", "NEEDS_INPUT chain", ["s1"])] }),
};

/** Scripted stand-ins for the three agents; they record what they were given. */
function makeAgents() {
  const log = {
    plannerInputs: [] as PlannerInput[],
    execInputs: [] as ExecutorInput[],
    answererClarifications: [] as Clarification[][],
  };
  const planner = {
    async plan(input: PlannerInput): Promise<Plan> {
      log.plannerInputs.push(input);
      if (input.pending) {
        const reply = input.pending.reply;
        if (reply.startsWith("unclear")) return P({ reply_verdict: "unclear" });
        if (reply.startsWith("unrelated")) return P({ reply_verdict: "unrelated" });
        if (input.request === "ask-forever") {
          return P({ reply_verdict: "answered", clarifying_question: `Follow-up #${input.clarifications.length + 2}?` });
        }
        return P({ reply_verdict: "answered", steps: [S("s1", `balance of ${reply}`)] });
      }
      if (input.request === "ask-plan" || input.request === "ask-forever") return P({ clarifying_question: "Which wallet?" });
      return FIXED[input.request] ?? P({ direct_answer: `new request: ${input.request}` });
    },
  };
  const executor = {
    async execute(input: ExecutorInput): Promise<ExecutorResult> {
      log.execInputs.push(input);
      if (input.task.startsWith("FAIL")) return { status: "failed", output: null, error: "tool error", question: null, reply_verdict: null };
      if (input.task.startsWith("NEEDS_INPUT")) {
        if (!input.pending) return { status: "needs_input", output: null, error: null, question: "Which chain?", reply_verdict: null };
        if (input.pending.reply.startsWith("unclear")) {
          return { status: "needs_input", output: null, error: null, question: null, reply_verdict: "unclear" };
        }
        return ok(`done(${input.task} on ${input.pending.reply})`, "answered");
      }
      return ok(`done(${input.task})`);
    },
  };
  const answerer = {
    async answer(_r: string, summary: string, clarifications: Clarification[]) {
      log.answererClarifications.push(clarifications);
      return `ANSWER:${summary}`;
    },
  };
  return { planner, executor, answerer, log };
}

function makeOrchestrator(store: StateStore, clock?: { t: number }) {
  const agents = makeAgents();
  const o = new Orchestrator({
    store, historyLimit: 10, ...agents,
    clarify: { ttlMs: 180_000, maxQuestions: 2 },
    ...(clock ? { now: () => clock.t } : {}),
  });
  return { o, log: agents.log };
}

/** The same behaviour must hold on every store. `reopen` simulates an app restart. */
async function scenarios(label: string, store0: StateStore, reopen: (s: StateStore) => StateStore) {
  let store = store0;
  const expectWaiting = (t: TurnResult, includes: string) => {
    assert.equal(t.status, "waiting", `expected waiting, got ${t.status}: ${t.answer}`);
    assert.ok(t.answer.includes(includes), `"${t.answer}" should include "${includes}"`);
  };

  // A. Basic flow: direct answer, dependent steps, stop on first failure.
  {
    const { o, log } = makeOrchestrator(store);
    assert.equal((await o.handle("a", "hi")).answer, "Hello!");
    assert.equal((await o.handle("a", "two")).status, "completed");
    assert.equal(log.execInputs[0]!.context, null);
    assert.match(log.execInputs[1]!.context!, /\[s1\] balance A\n→ done\(balance A\)/); // s2 got s1's result
    assert.equal((await o.handle("a", "fail")).status, "failed");
    assert.equal(log.execInputs.length, 3); // s2 of "fail" never ran
    assert.equal(log.plannerInputs[2]!.history.length, 4); // 2 earlier turns
  }

  // B. Planner question → answered → plan runs; Answerer sees the Q&A; survives a restart.
  {
    let { o } = makeOrchestrator(store);
    expectWaiting(await o.handle("b", "ask-plan"), "Which wallet?");
    store = reopen(store); // restart while waiting
    const fresh = makeOrchestrator(store);
    const t = await fresh.o.handle("b", "wallet A");
    assert.equal(t.status, "completed");
    assert.equal(t.answer, "ANSWER:[s1] balance of wallet A\n→ done(balance of wallet A)");
    const pi = fresh.log.plannerInputs[0]!;
    assert.equal(pi.request, "ask-plan"); // original request, not the reply
    assert.deepEqual(pi.pending, { question: "Which wallet?", reply: "wallet A" });
    assert.deepEqual(fresh.log.answererClarifications[0], [
      { kind: "planner_question", stepId: null, question: "Which wallet?", answer: "wallet A" },
    ]);
    assert.deepEqual(store.loadRecentMessages("b", 10).map((m) => `${m.role}:${m.content.slice(0, 14)}`), [
      "user:ask-plan", "assistant:Which wallet?", "user:wallet A", "assistant:ANSWER:[s1] ba",
    ]);
    assert.equal(store.getWaitingRun("b"), null);
    o = fresh.o;
  }

  // C. Re-ask ladder: unclear → re-ask, unrelated → final warning (+/cancel), third → auto-cancel.
  {
    const { o } = makeOrchestrator(store);
    expectWaiting(await o.handle("c", "ask-plan"), "Which wallet?");
    expectWaiting(await o.handle("c", "unclear reply"), "That didn't answer my question. Which wallet?");
    const warn = await o.handle("c", "unrelated: what's the weather");
    expectWaiting(warn, "I still don't have what I need to continue. Please answer: Which wallet?");
    assert.ok(warn.answer.includes("/cancel"));
    const end = await o.handle("c", "unclear again");
    assert.equal(end.status, "cancelled");
    assert.match(end.answer, /couldn't get the information I needed/);
    assert.equal(store.getWaitingRun("c"), null);
    // the next message is a normal new request
    assert.equal((await o.handle("c", "hi")).answer, "Hello!");
  }

  // D. /cancel while waiting, and with nothing to cancel.
  {
    const { o } = makeOrchestrator(store);
    expectWaiting(await o.handle("d", "ask-plan"), "Which wallet?");
    const c = await o.handle("d", "/cancel");
    assert.equal(c.status, "cancelled");
    assert.equal(store.getWaitingRun("d"), null);
    assert.equal((await o.handle("d", "/CANCEL")).answer, "There is nothing to cancel.");
  }

  // E. Expiry: a reply after the TTL is treated as a new request.
  {
    const clock = { t: Date.now() };
    const { o, log } = makeOrchestrator(store, clock);
    expectWaiting(await o.handle("e", "ask-plan"), "Which wallet?");
    clock.t += 179_000; // still within 3 min: would be accepted
    assert.ok(store.getWaitingRun("e"));
    clock.t += 2_000; // now past 3 min
    const t = await o.handle("e", "hi");
    assert.equal(t.answer, "Hello!");
    assert.equal(log.plannerInputs.at(-1)!.pending, null); // not treated as a reply
    assert.equal(store.getWaitingRun("e"), null);
  }

  // F. Executor question mid-plan: s1 is NOT re-run, s2 resumes with the answer.
  {
    const { o, log } = makeOrchestrator(store);
    expectWaiting(await o.handle("f", "exec-ask"), "Which chain?");
    const w = store.getWaitingRun("f")!;
    assert.equal(w.kind, "executor_question");
    assert.equal(w.stepId, "s2");
    assert.deepEqual(Object.keys(w.completedSteps), ["s1"]);
    expectWaiting(await o.handle("f", "unclear: dunno"), "That didn't answer my question. Which chain?");
    const t = await o.handle("f", "mainnet");
    assert.equal(t.status, "completed");
    const tasks = log.execInputs.map((i) => i.task);
    assert.deepEqual(tasks, ["balance A", "NEEDS_INPUT chain", "NEEDS_INPUT chain", "NEEDS_INPUT chain"]);
    assert.match(log.execInputs.at(-1)!.context!, /done\(balance A\)/); // s1's saved result reused
    assert.deepEqual(log.execInputs.at(-1)!.pending, { question: "Which chain?", reply: "mainnet" });
  }

  // G. Question cap: a 3rd distinct question cancels the run.
  {
    const { o } = makeOrchestrator(store);
    expectWaiting(await o.handle("g", "ask-forever"), "Which wallet?");
    expectWaiting(await o.handle("g", "wallet A"), "Follow-up #2?");
    const t = await o.handle("g", "answer 2");
    assert.equal(t.status, "cancelled");
    assert.match(t.answer, /more details than I can ask for/);
  }

  // H. Atomic claim: only one caller can move waiting → running.
  {
    const { o } = makeOrchestrator(store);
    await o.handle("h", "ask-plan");
    const runId = store.getWaitingRun("h")!.runId;
    assert.equal(store.claimWaitingRun(runId), true);
    assert.equal(store.claimWaitingRun(runId), false);
  }

  console.error(`[offline] orchestrator + clarification (${label}) OK`);
  return store;
}

// validatePlan normalisation
assert.throws(() => validatePlan(P({ steps: [S("a", "", ["b"])] }), 5));
assert.throws(() => validatePlan(P({}), 5));
assert.equal(validatePlan(P({ reply_verdict: "answered", steps: [S("a", "x")] }), 5, false).reply_verdict, null);
assert.equal(validatePlan(P({ steps: [S("a", "x")] }), 5, true).reply_verdict, "answered");
assert.deepEqual(validatePlan(P({ reply_verdict: "unclear", steps: [S("a", "x")] }), 5, true).steps, []);
assert.deepEqual(validatePlan(P({ clarifying_question: "q?", direct_answer: "a", steps: [S("a", "x")] }), 5).steps, []);

// memory
await scenarios("memory", new InMemoryStateStore(), (s) => s);

// local sqlite (restart = close + reopen the file)
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-test-"));
  const file = path.join(dir, "agent.db");
  const last = await scenarios("sqlite", new LocalSqliteStore(file), (s) => (s.close(), new LocalSqliteStore(file)));
  last.close();
  const db = new Database(file, { readonly: true });
  assert.equal(db.pragma("journal_mode", { simple: true }), "wal");
  const statuses = db.prepare("SELECT status FROM agent_runs ORDER BY started_at").all().map((r: any) => r.status);
  for (const s of ["completed", "failed", "cancelled", "expired"]) assert.ok(statuses.includes(s), `missing ${s}`);
  assert.deepEqual(db.pragma("foreign_key_check"), []);
  db.close();
  fs.rmSync(dir, { recursive: true });
}

// local sqlite: upgrade of a file created before clarification support
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-upgrade-"));
  const file = path.join(dir, "agent.db");
  const old = new Database(file);
  old.exec(`
    CREATE TABLE agent_sessions (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
    CREATE TABLE agent_runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES agent_sessions(id), user_message TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('running','completed','failed')), plan_json TEXT, final_answer TEXT, error TEXT,
      started_at INTEGER NOT NULL, finished_at INTEGER) STRICT;
    CREATE TABLE agent_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES agent_sessions(id),
      run_id TEXT REFERENCES agent_runs(id), role TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
    INSERT INTO agent_sessions VALUES ('old', 1, 1);
    INSERT INTO agent_runs (id, session_id, user_message, status, plan_json, started_at)
      VALUES ('r-old', 'old', 'q', 'completed', '{"goal":"g","direct_answer":"a","steps":[]}', 1);
    INSERT INTO agent_messages (session_id, run_id, role, content, created_at) VALUES ('old', 'r-old', 'user', 'q', 1);`);
  old.close();
  const store = new LocalSqliteStore(file);
  assert.deepEqual(store.loadRecentMessages("old", 5).map((m) => m.content), ["q"]);
  const { o } = makeOrchestrator(store);
  assert.equal((await o.handle("old", "ask-plan")).status, "waiting"); // new statuses work
  store.close();
  fs.rmSync(dir, { recursive: true });
  console.error("[offline] local sqlite upgrade of old agent_runs OK");
}

// core-db store (encrypted app.db helpers) on a temp file with a throwaway key
{
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agent-coredb-")));
  const dbPath = path.join(dir, "app.db");
  const key = crypto.randomBytes(32);
  const testOverrides = { dbPath, keyProvider: { getOrCreateKey: () => Buffer.from(key) } }; // core wipes the buffer after use
  const coreRoot = config.store.coreRoot;
  const open = () => new CoreDbStateStore({ coreRoot, testOverrides });

  const last = await scenarios("core-db", open(), (s) => (s.close(), open()));
  const { query } = await import("../../../core/src/db/index.js");
  const names = query<{ name: string }>("SELECT name FROM schema_migrations").map((r) => r.name);
  for (const n of ["create_agent_tables", "agent_runs_clarification", "agent_chat_ownership"]) assert.ok(names.includes(n), `missing ${n}`);
  assert.deepEqual(query("PRAGMA foreign_key_check"), []);
  // Finding 3: a store that doesn't own the DB must not close the shared connection.
  const guest = new CoreDbStateStore({ coreRoot, ownsDatabase: false });
  guest.close();
  assert.ok(query("SELECT 1 AS ok").length === 1, "shared DB was closed by a non-owning store");
  guest.ensureSession("guest-check"); // still usable
  const cl = query<{ c: string }>("SELECT clarifications_json c FROM agent_runs WHERE session_id = 'b'")[0]!.c;
  assert.deepEqual(JSON.parse(cl), [{ kind: "planner_question", step_id: null, question: "Which wallet?", answer: "wallet A" }]);
  last.close();

  // Encrypted on disk: no plain SQLite header, and the chat text is not readable.
  const bytes = fs.readFileSync(dbPath);
  assert.notEqual(bytes.subarray(0, 15).toString("latin1"), "SQLite format 3");
  assert.equal(bytes.includes(Buffer.from("Which wallet?")), false);
  fs.rmSync(dir, { recursive: true });
  console.error("[offline] core-db store (encrypted, all core migrations) OK");
}

// ---- Per-turn options: event routing (finding 1) and cancellation (finding 2) --------------
import type { OrchestratorEvent } from "../src/orchestrator.js";
{
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const calls = { planner: 0, executed: [] as string[], answerer: 0 };
  const controllers = new Map<string, AbortController>();
  const store = new InMemoryStateStore();
  const o = new Orchestrator({
    store, historyLimit: 10, clarify: { ttlMs: 180_000, maxQuestions: 2 },
    planner: {
      async plan(input: PlannerInput): Promise<Plan> {
        calls.planner++;
        await sleep(input.request.endsWith("slow") ? 30 : 5); // interleave the two turns
        return P({ steps: [S("s1", `${input.request}:a`), S("s2", `${input.request}:b`, ["s1"])] });
      },
    },
    executor: {
      async execute(input: ExecutorInput): Promise<ExecutorResult> {
        calls.executed.push(input.task);
        if (input.task === "abort-step:a") controllers.get("abort-step")!.abort("stop"); // abort mid-step
        await sleep(5);
        return ok(`done(${input.task})`);
      },
    },
    answerer: {
      async answer(_r: string, _s: string, _c: Clarification[], call?: { signal?: AbortSignal }) {
        calls.answerer++;
        if (call?.signal === controllers.get("abort-answer")?.signal) controllers.get("abort-answer")!.abort("stop");
        if (call?.signal?.aborted) throw new Error("aborted");
        return "ANSWER";
      },
    },
  });

  // Finding 1: two concurrent turns, each with its own sink, get only their own events.
  const sinkA: OrchestratorEvent[] = [], sinkB: OrchestratorEvent[] = [];
  const [ra, rb] = await Promise.all([
    o.handle("ua", "A-slow", { onEvent: (e) => sinkA.push(e) }),
    o.handle("ub", "B", { onEvent: (e) => sinkB.push(e) }),
  ]);
  assert.equal(ra.status, "completed"); assert.equal(rb.status, "completed");
  const tasks = (sink: OrchestratorEvent[]) => sink.flatMap((e) => (e.type === "step_start" ? [e.step.task] : []));
  assert.deepEqual(tasks(sinkA), ["A-slow:a", "A-slow:b"]);
  assert.deepEqual(tasks(sinkB), ["B:a", "B:b"]);

  // Finding 2a: already aborted → nothing runs, stored as cancelled.
  const pre = new AbortController(); pre.abort("stop");
  const plannerBefore = calls.planner;
  const c1 = await o.handle("uc", "pre-aborted", { signal: pre.signal });
  assert.equal(c1.status, "cancelled");
  assert.equal(calls.planner, plannerBefore);
  assert.equal(store.runs.get(c1.runId!)!.status, "cancelled");

  // Finding 2b: aborted during s1 → s1 recorded failed:aborted, s2 never runs.
  controllers.set("abort-step", new AbortController());
  const c2 = await o.handle("ud", "abort-step", { signal: controllers.get("abort-step")!.signal });
  assert.equal(c2.status, "cancelled");
  assert.ok(!calls.executed.includes("abort-step:b"), "s2 ran after abort");
  const steps = store.runs.get(c2.runId!)!.steps;
  assert.equal(steps.get("s1")!.error, "aborted");
  assert.equal(steps.has("s2"), false);

  // Finding 2c: aborted while answering → cancelled, not a "completed" fallback.
  controllers.set("abort-answer", new AbortController());
  const c3 = await o.handle("ue", "abort-answer", { signal: controllers.get("abort-answer")!.signal });
  assert.equal(c3.status, "cancelled");

  // The CLI path (no options) still works.
  assert.equal((await o.handle("uf", "plain")).status, "completed");
  console.error("[offline] per-turn events + cancellation OK");
}

// ---- Reference gate wrapper around the MCP server -------------------------------------------
import { coerceNumbers, withReferenceGate } from "../src/adapters/resolving-mcp-server.js";
import type { MCPServer } from "@openai/agents";
{
  const seen: { args: unknown; meta: unknown }[] = [];
  const inner = {
    name: "fake", cacheToolsList: true, toolFilter: { allowedToolNames: ["read_chain"] },
    connect: async () => {}, close: async () => {}, invalidateToolsCache: async () => {},
    listTools: async () => [{ name: "read_chain", inputSchema: { type: "object", properties: { address: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" } } } }],
    callTool: async (_n: string, args: unknown, meta: unknown) => {
      seen.push({ args, meta });
      return [{ type: "text", text: '{"address":"0xd8da6bf26964af9d7eed9e03e53415d37aa96045","balance":"1"}' }];
    },
  } as unknown as MCPServer;
  const gate = {
    async resolveArgs(args: Record<string, unknown> | null, scope: { userId: string }) {
      if (scope.userId !== "alice") return { ok: false as const, code: "REFERENCE_NOT_FOUND", message: "nope" };
      return { ok: true as const, args: { ...args, address: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045" } };
    },
    maskOutput: async (text: string) => text.replace(/0xd8da6bf26964af9d7eed9e03e53415d37aa96045/gi, "<Placeholder_Public_address1>"),
  };
  const wrapped = withReferenceGate(inner, gate);
  assert.deepEqual(wrapped.toolFilter, { allowedToolNames: ["read_chain"] }); // allowlist preserved

  // Schema: placeholders allowed through the regex-checked field.
  const [tool] = await wrapped.listTools();
  const address = (tool!.inputSchema as any).properties.address;
  assert.equal(address.pattern, undefined);
  assert.match(address.description, /placeholder/);

  // A chat turn: host from the run context → meta → gate; the child never sees the host.
  const metaFor = (context: unknown) => wrapped.toolMetaResolver!({ runContext: { context } as any, serverName: "fake", toolName: "read_chain", arguments: null });
  const meta = await metaFor({ userId: "alice", chatSessionId: "c1", firewall: { verdict: "ALLOW", traceId: "t" } });
  const out = await wrapped.callTool("read_chain", { address: "<Placeholder_Public_address1>" }, meta);
  // The host goes on to the inner server (withHostMeta turns it into the tool server's _meta).
  assert.deepEqual(seen.at(-1)?.args, { address: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045" });
  assert.deepEqual(seen.at(-1)?.meta, meta);
  assert.equal(String(out[0]?.["text"]), '{"address":"<Placeholder_Public_address1>","balance":"1"}');

  // Unresolvable → error result to the model; the tool is not called.
  const calls = seen.length;
  const denied = await wrapped.callTool("read_chain", { address: "<Placeholder_Public_address1>" }, await metaFor({ userId: "bob", chatSessionId: "c2" }));
  assert.match(String(denied[0]?.["text"]), /REFERENCE_NOT_FOUND/);
  assert.equal(seen.length, calls);

  // CLI (no host): untouched pass-through.
  assert.equal(await metaFor(undefined), null);
  await wrapped.callTool("read_chain", { address: "0xabc" }, undefined);
  assert.deepEqual(seen.at(-1), { args: { address: "0xabc" }, meta: undefined });
  // Number fields take placeholders as strings, and get the real number back after resolution.
  const relaxed = (tool!.inputSchema as any);
  assert.ok(relaxed);
  assert.deepEqual(coerceNumbers({ chain_id: "31337", nested: { n: "5" }, list: ["1"] }, {
    type: "object",
    properties: { chain_id: { type: "integer" }, nested: { type: "object", properties: { n: { type: "number" } } }, list: { type: "array", items: { type: "integer" } } },
  }), { chain_id: 31337, nested: { n: 5 }, list: [1] });
  assert.deepEqual(coerceNumbers({ chain_id: "<Placeholder_Number1>", to: "123" }, { type: "object", properties: { chain_id: { type: "integer" }, to: { type: "string" } } }),
    { chain_id: "<Placeholder_Number1>", to: "123" }); // unresolved / string fields untouched

  // reference_calculator resolves placeholders itself through the gate: its arguments pass through UNCHANGED
  // (even for a chat whose gate would refuse them), and the host meta still goes on for withHostMeta.
  for (const host of [{ userId: "alice", chatSessionId: "c1" }, { userId: "bob", chatSessionId: "c2" }]) {
    const before = seen.length;
    const calcMeta = await metaFor(host);
    await wrapped.callTool("reference_calculator", { expression: "<Placeholder_Number1> + <Placeholder_Number2>" }, calcMeta);
    assert.equal(seen.length, before + 1);
    assert.deepEqual(seen.at(-1), { args: { expression: "<Placeholder_Number1> + <Placeholder_Number2>" }, meta: calcMeta });
  }
  console.error("[offline] reference gate MCP wrapper OK");
}

// ---- Planner last-resort parsing + no provider errors shown to the user ------------------------
import { parsePlanText } from "../src/agent/planner.js";
{
  const good = '{"goal":"g","direct_answer":"hi","clarifying_question":null,"reply_verdict":null,"steps":[]}';
  assert.equal(parsePlanText(`Sure! Here is the plan:\n${good}\nDone.`).direct_answer, "hi"); // extra text tolerated
  assert.throws(() => parsePlanText("no json here"), /no JSON object/);
  assert.throws(() => parsePlanText("{not json}"), /not valid JSON/);
  assert.throws(() => parsePlanText('{"goal":"g"}'), /did not match the plan schema/); // same schema as JSON mode

  const store = new InMemoryStateStore();
  const o = new Orchestrator({
    store, historyLimit: 10, clarify: { ttlMs: 180_000, maxQuestions: 2 },
    planner: { plan: async () => { throw new Error("400 Generated JSON does not match the expected schema. failed_generation ..."); } },
    executor: { execute: async () => ok("x") },
    answerer: { answer: async () => "x" },
  });
  const t = await o.handle("pf", "check my balance");
  assert.equal(t.status, "failed");
  assert.doesNotMatch(t.answer, /400|schema|failed_generation/); // user sees a plain message
  assert.match(store.runs.get(t.runId!)!.error!, /^planner: 400 Generated JSON/); // details kept for debugging
  assert.doesNotMatch(store.loadRecentMessages("pf", 5).at(-1)!.content, /400/); // not in chat memory either
  console.error("[offline] planner fallback parsing + clean failure message OK");
}

// ---- Token registry: the model looks addresses up instead of writing them from memory ----------
import { lookupToken, TOKENS } from "../src/registry/tokens.js";
{
  // Every address is valid EIP-55 (a typo in the registry fails here, not in a tool call).
  const viemPath = "../../../core/node_modules/viem/_esm/index.js"; // core's copy; the agent package has no viem
  const { getAddress } = (await import(viemPath)) as { getAddress: (a: string) => string };
  for (const t of TOKENS) assert.equal(getAddress(t.address), t.address, `${t.symbol}@${t.chainId} checksum`);
  const keys = TOKENS.map((t) => `${t.symbol}@${t.chainId}`);
  assert.equal(new Set(keys).size, keys.length, "no duplicate symbol per chain");

  const usdc = lookupToken(" usdc ", 1);
  assert.ok("found" in usdc && usdc.address === "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" && usdc.decimals === 6);
  const sep = lookupToken("USDC", 11155111);
  assert.ok("found" in sep && sep.address !== ("found" in usdc ? usdc.address : "")); // per chain, not per symbol
  const unknown = lookupToken("PEPE", 1);
  assert.ok("error" in unknown && unknown.error.code === "TOKEN_NOT_IN_REGISTRY" && /ask the user/.test(unknown.error.message));
  const chain = lookupToken("USDC", 137);
  assert.ok("error" in chain && chain.error.code === "CHAIN_NOT_IN_REGISTRY");
  console.error("[offline] token registry OK");
}

// Only a newly promoted simulation emits ticket_ready.
import { shownTicketId } from "../src/agent/executor.js";
{
  const shown = { status: "simulation_passed", ticketCreated: true, ticketId: "run-1", stepCount: 1 };
  assert.equal(shownTicketId(JSON.stringify(shown)), "run-1", "bare JSON result");
  assert.equal(shownTicketId(JSON.stringify([{ type: "text", text: JSON.stringify(shown) }])), "run-1", "MCP content array");
  assert.equal(shownTicketId(JSON.stringify({ type: "text", text: JSON.stringify(shown) })), "run-1", "one MCP text item");
  assert.equal(shownTicketId(JSON.stringify({ content: [{ type: "text", text: JSON.stringify(shown) }] })), "run-1", "{ content }");
  assert.equal(shownTicketId(JSON.stringify({ status: "simulation_stale", simulationId: "run-1" })), null, "stale names no ticket");
  assert.equal(shownTicketId(JSON.stringify({ status: "simulation_passed", ticketId: "run-1" })), null, "an existing ticket does not open again");
  assert.equal(shownTicketId(JSON.stringify({ error: { code: "SIMULATION_FAILED" } })), null, "an error names no ticket");
  assert.equal(shownTicketId("not json"), null);
  console.error("[offline] simulate_transaction ticket_ready parsing OK");
}
