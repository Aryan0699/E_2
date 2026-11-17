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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-coredb-"));
  const dbPath = path.join(dir, "app.db");
  const key = crypto.randomBytes(32);
  const testOverrides = { dbPath, keyProvider: { getOrCreateKey: () => Buffer.from(key) } }; // core wipes the buffer after use
  const coreRoot = config.store.coreRoot;
  const open = () => new CoreDbStateStore({ coreRoot, testOverrides });

  const last = await scenarios("core-db", open(), (s) => (s.close(), open()));
  const { query } = await import("../../../core/src/db/index.js");
  assert.deepEqual(query<{ version: number }>("SELECT version FROM schema_migrations ORDER BY version").map((r) => r.version), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(query("PRAGMA foreign_key_check"), []);
  const cl = query<{ c: string }>("SELECT clarifications_json c FROM agent_runs WHERE session_id = 'b'")[0]!.c;
  assert.deepEqual(JSON.parse(cl), [{ kind: "planner_question", step_id: null, question: "Which wallet?", answer: "wallet A" }]);
  last.close();

  // Encrypted on disk: no plain SQLite header, and the chat text is not readable.
  const bytes = fs.readFileSync(dbPath);
  assert.notEqual(bytes.subarray(0, 15).toString("latin1"), "SQLite format 3");
  assert.equal(bytes.includes(Buffer.from("Which wallet?")), false);
  fs.rmSync(dir, { recursive: true });
  console.error("[offline] core-db store (encrypted, migrations 1-6) OK");
}
