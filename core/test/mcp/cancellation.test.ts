// Cancellation of MCP tool calls and the abort records written for them.
//
// No network and no Python: `fetch` is replaced by a stub that hangs until its
// signal aborts, and the encrypted app database lives in a temp directory with
// a static test key.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, test, type TestContext } from "node:test";

import { loadConfig, setConfig } from "../../src/config/env.js";
import { closeDatabase, execute, initDatabase, queryOne } from "../../src/db/index.js";
import { createLogger } from "../../src/logger/logger.js";
import { defineTool, type ToolDef } from "../../src/mcp/define_tool.js";
import {
  configureReferenceCalculatorRuntime,
  referenceCalculator,
  resetReferenceCalculatorRuntimeForTests,
} from "../../src/mcp/mcp_tools/reference_calculator.js";
import {
  configureResolveMcpRuntime,
  resetResolveMcpRuntimeForTests,
  resolveMcp,
} from "../../src/mcp/mcp_tools/resolve.js";
import { tools } from "../../src/mcp/registry.js";
import {
  ToolError,
  abortable,
  throwIfAborted,
  withTimeout,
} from "../../src/mcp/utils/errors.js";
import {
  MAX_ABORT_REASON_LENGTH,
  listToolAborts,
  recordToolAbort,
} from "../../src/repositories/tool-aborts.repository.js";
import { extractContent } from "../../src/mcp/mcp_tools/extract/extract.js";
import { StaticKeyProvider } from "../helpers.js";

// ─── Setup ───────────────────────────────────────────────────────────────────

const ADDRESS = "0x1111111111111111111111111111111111111111";
let dir: string;

function config(overrides: Record<string, string> = {}) {
  // Not testConfig(): that one needs python3, and nothing here touches the firewall.
  return loadConfig({
    LOG_LEVEL: process.env["TEST_LOG_LEVEL"] ?? "fatal",
    APP_DB_PATH: path.join(dir, "app.db"),
    VAULT_DB_PATH: path.join(dir, "vault.db"),
    FIREWALL_AUTO_DOWNLOAD_MODEL: "false",
    ...overrides,
  });
}

before(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cancel-db-")));
  const cfg = config();
  setConfig(cfg);
  initDatabase({ config: cfg, logger: createLogger(cfg.log, { service: "test", fd: 2 }), keyProvider: new StaticKeyProvider() });
  process.env["ABI_FETCH"] = "test-key";
  process.env["ETHERSCAN_API_KEY"] = "test-key";
  process.env["FIAT_FETCH"] = "test-key";
  process.env["RPC_URL_1"] = "http://127.0.0.1:9/rpc";
});

after(() => {
  closeDatabase();
  setConfig(null);
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => execute("DELETE FROM tool_aborts"));
afterEach(() => {
  releaseHangingFetches();
  resetResolveMcpRuntimeForTests();
  setConfig(config());
});

// ─── Helpers ─────────────────────────────────────────────────────────────────

const realFetch = globalThis.fetch;
const pending = new Set<(error: unknown) => void>();

/** Replaces fetch with one that never answers; it rejects only when its signal aborts (like real fetch). */
function hangFetch(t: TestContext): { calls: Array<{ signal: AbortSignal | undefined }>; started: Promise<void> } {
  const calls: Array<{ signal: AbortSignal | undefined }> = [];
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  globalThis.fetch = ((_url: unknown, init?: RequestInit) => {
    const signal = init?.signal ?? undefined;
    calls.push({ signal });
    markStarted();
    return new Promise<Response>((_resolve, reject) => {
      pending.add(reject);
      // Real fetch rejects with signal.reason, which for an MCP cancel is the client's string.
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  }) as typeof fetch;
  t.after(() => (globalThis.fetch = realFetch));
  return { calls, started };
}

/** Settles every still-hanging fetch, so abandoned calls (read_chain) don't keep the process alive. */
function releaseHangingFetches(): void {
  for (const reject of pending) reject(new Error("released by test"));
  pending.clear();
}

function tool(name: string): ToolDef {
  const found = tools.find((t) => t.name === name);
  assert.ok(found, `tool ${name} is registered`);
  return found;
}

function errorOf(result: { isError?: boolean | undefined; structuredContent?: unknown }) {
  assert.equal(result.isError, true, "result is an error");
  return (result.structuredContent as { error: { code: string; category: string; retryable: boolean } }).error;
}

/** Collects the JSON lines the server writes to stderr. */
function captureStderr(t: TestContext): Array<Record<string, unknown>> {
  const lines: Array<Record<string, unknown>> = [];
  t.mock.method(console, "error", (line: unknown) => {
    try {
      lines.push(JSON.parse(String(line)));
    } catch {
      lines.push({ raw: String(line) });
    }
  });
  return lines;
}

/** Starts a tool call, waits until it is inside fetch, then cancels it like the SDK does. */
async function cancelDuringFetch(t: TestContext, name: string, args: unknown, reason = "user clicked stop") {
  const { calls, started } = hangFetch(t);
  const controller = new AbortController();
  const call = tool(name).run(args, { signal: controller.signal, requestId: 42 });
  await started;
  controller.abort(reason);
  return { result: await call, calls };
}

// ─── Error helpers ───────────────────────────────────────────────────────────

test("throwIfAborted throws CANCELLED only for an aborted signal", () => {
  throwIfAborted(undefined);
  throwIfAborted(new AbortController().signal);
  const controller = new AbortController();
  controller.abort("stop");
  assert.throws(() => throwIfAborted(controller.signal), (e: unknown) => e instanceof ToolError && e.code === "CANCELLED");
});

test("abortable passes results through and rejects with CANCELLED on abort", async () => {
  assert.equal(await abortable(Promise.resolve(1), new AbortController().signal), 1);

  const controller = new AbortController();
  const never = new Promise<never>(() => undefined);
  const raced = abortable(never, controller.signal);
  controller.abort("stop");
  await assert.rejects(raced, (e: unknown) => e instanceof ToolError && e.code === "CANCELLED");
});

test("withTimeout still reports a timeout as TimeoutError, not a cancel", async () => {
  const signal = withTimeout(new AbortController().signal, 10);
  await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
  assert.equal((signal.reason as Error).name, "TimeoutError");
});

// ─── defineTool ──────────────────────────────────────────────────────────────

test("an already-cancelled call never reaches the handler", async (t) => {
  captureStderr(t);
  let called = false;
  const def = defineTool({ name: "probe", description: "", inputSchema: {}, handler: async () => (called = true) });
  const controller = new AbortController();
  controller.abort("stop");

  const error = errorOf(await def.run({}, { signal: controller.signal }));
  assert.equal(called, false);
  assert.equal(error.code, "CANCELLED");
  assert.equal(error.category, "cancelled");
  assert.equal(error.retryable, false);
});

test("any error thrown by a cancelled call is reported as CANCELLED", async (t) => {
  captureStderr(t);
  const controller = new AbortController();
  const def = defineTool({
    name: "probe",
    description: "",
    inputSchema: {},
    handler: async () => {
      controller.abort("stop");
      throw new ToolError("UPSTREAM_ERROR", "socket closed");
    },
  });
  assert.equal(errorOf(await def.run({}, { signal: controller.signal })).code, "CANCELLED");
});

test("a call that finishes after the cancel is reported as CANCELLED", async (t) => {
  captureStderr(t);
  const controller = new AbortController();
  const def = defineTool({
    name: "probe",
    description: "",
    inputSchema: {},
    handler: async () => {
      controller.abort("stop");
      return "finished anyway";
    },
  });
  assert.equal(errorOf(await def.run({}, { signal: controller.signal })).code, "CANCELLED");
});

test("calls that are not cancelled keep their own result and error codes", async (t) => {
  captureStderr(t);
  const ok = defineTool({ name: "ok", description: "", inputSchema: {}, handler: async () => "fine" });
  const result = await ok.run({}, { signal: new AbortController().signal });
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.content, [{ type: "text", text: "fine" }]);

  const failing = defineTool({
    name: "failing",
    description: "",
    inputSchema: {},
    handler: async () => {
      throw new ToolError("TIMEOUT", "slow");
    },
  });
  assert.equal(errorOf(await failing.run({}, {})).code, "TIMEOUT");
});

// ─── Tools: real cancellation ────────────────────────────────────────────────

test("get_abi aborts its Etherscan request on cancel", async (t) => {
  captureStderr(t);
  const { result, calls } = await cancelDuringFetch(t, "get_abi", { contract_address: ADDRESS, tag: 1 });
  assert.equal(errorOf(result).code, "CANCELLED");
  assert.equal(calls.length, 1, "stops after the first request; the ABI fetch never starts");
  assert.equal(calls[0]!.signal?.aborted, true);
});

test("get_sol_code aborts its Etherscan request on cancel", async (t) => {
  captureStderr(t);
  const { result, calls } = await cancelDuringFetch(t, "get_sol_code", { contract_address: ADDRESS });
  assert.equal(errorOf(result).code, "CANCELLED");
  assert.equal(calls[0]!.signal?.aborted, true);
});

test("fiat_fetch aborts its CoinGecko request on cancel", async (t) => {
  captureStderr(t);
  const { result, calls } = await cancelDuringFetch(t, "fiat_fetch", { base_asset: "USD", target_asset: "EUR" });
  assert.equal(errorOf(result).code, "CANCELLED");
  assert.equal(calls[0]!.signal?.aborted, true);
});

test("fiat_fetch times out after HTTP_TIMEOUT_MS and reports TIMEOUT, not CANCELLED", async (t) => {
  captureStderr(t);
  setConfig(config({ HTTP_TIMEOUT_MS: "30" }));
  hangFetch(t);
  const error = errorOf(await tool("fiat_fetch").run({ base_asset: "USD", target_asset: "EUR" }, {
    signal: new AbortController().signal,
  }));
  assert.equal(error.code, "TIMEOUT");
});

test("read_chain returns CANCELLED at once even though the RPC call cannot be aborted", async (t) => {
  captureStderr(t);
  const { result } = await cancelDuringFetch(t, "read_chain", {
    operation: "account_read",
    chain_id: 1,
    address: ADDRESS,
    include: ["balance"],
  });
  assert.equal(errorOf(result).code, "CANCELLED");
});

test("extract does not launch a browser for an already-cancelled call", async () => {
  const controller = new AbortController();
  controller.abort("stop");
  const started = performance.now();
  await assert.rejects(
    extractContent(["https://example.com"], { signal: controller.signal }),
    (e: unknown) => e instanceof ToolError && e.code === "CANCELLED",
  );
  assert.ok(performance.now() - started < 1_000, "returned without starting Chromium");
});

// ─── Tools: stop before writing ──────────────────────────────────────────────

test("reference_calculator writes no row when cancelled before saving", async (t) => {
  // Raw numbers are not accepted: a stub gate resolves two firewall placeholders.
  const values: Record<string, string> = { "<Placeholder_Number1>": "1", "<Placeholder_Number2>": "2" };
  let reserved = 0; // stands in for the vault's number counter
  configureReferenceCalculatorRuntime({
    gate: {
      resolveArgs: async (args) => ({ ok: true as const, args: { value: values[String(args?.["value"])] ?? null } }),
    },
    reserveNumberName: () => `<Placeholder_Number${100 + ++reserved}>`,
    getHostScope: () => ({ userId: "u1", chatSessionId: "s1" }),
  });
  t.after(() => resetReferenceCalculatorRuntimeForTests());

  const count = () => queryOne<{ n: number }>("SELECT count(*) AS n FROM calculator_references")!.n;
  const before = count();
  const controller = new AbortController();
  controller.abort("stop");
  await assert.rejects(
    referenceCalculator({ expression: "<Placeholder_Number1> + <Placeholder_Number2>" }, { signal: controller.signal }),
    (e: unknown) => e instanceof ToolError && e.code === "CANCELLED",
  );
  assert.equal(count(), before);
  assert.equal(reserved, 0, "a cancelled call does not use up a placeholder index");

  // Not cancelled: the row is written as before.
  await referenceCalculator({ expression: "<Placeholder_Number1> + <Placeholder_Number2>" }, { signal: new AbortController().signal });
  assert.equal(count(), before + 1);
  assert.equal(reserved, 1);
});

test("resolve does not start the resolver for a cancelled call", async () => {
  let called = false;
  configureResolveMcpRuntime({
    getVault: () => ({
      findMappingsByName: () => [],
      addPhonebookAddress() {
        called = true;
        throw new Error("must not be called");
      },
    }),
    getContact: () => ({ address: '0x2222222222222222222222222222222222222222' }),
    getIdentity: () => ({ userId: 'u1', sessionId: 's1', walletAddress: '0x1111111111111111111111111111111111111111' }),
  });
  const controller = new AbortController();
  controller.abort("stop");
  await assert.rejects(
    resolveMcp({ name: "Aryan" }, { signal: controller.signal }),
    (e: unknown) => e instanceof ToolError && e.code === "CANCELLED",
  );
  assert.equal(called, false);
});

// ─── Abort records ───────────────────────────────────────────────────────────

test("tools that use the database are marked usesDb", () => {
  const dbTools = tools.filter((t) => t.usesDb).map((t) => t.name).sort();
  assert.deepEqual(dbTools, [
    "build_smart_txn",
    "build_txn",
    "get_sol_code",
    "propose_transaction",
    "read_chain",
    "reference_calculator",
    "resolve",
    "simulate_transaction",
  ]);
});

test("an aborted database tool is printed and stored in tool_aborts", async (t) => {
  const stderr = captureStderr(t);
  const { result } = await cancelDuringFetch(t, "get_sol_code", { contract_address: ADDRESS }, "user clicked stop");
  assert.equal(errorOf(result).code, "CANCELLED");

  const rows = listToolAborts();
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.tool, "get_sol_code");
  assert.equal(rows[0]!.requestId, "42");
  assert.equal(rows[0]!.reason, "user clicked stop");
  assert.ok(rows[0]!.durationMs >= 0);

  const line = stderr.find((l) => l["event"] === "tool_aborted");
  assert.deepEqual(
    { tool: line?.["tool"], requestId: line?.["requestId"], usesDb: line?.["usesDb"], recorded: line?.["recorded"] },
    { tool: "get_sol_code", requestId: 42, usesDb: true, recorded: true },
  );
});

test("an aborted read-only tool is printed but not stored", async (t) => {
  const stderr = captureStderr(t);
  const { result } = await cancelDuringFetch(t, "get_abi", { contract_address: ADDRESS, tag: 1 });
  assert.equal(errorOf(result).code, "CANCELLED");

  assert.equal(listToolAborts().length, 0);
  const line = stderr.find((l) => l["event"] === "tool_aborted");
  assert.equal(line?.["tool"], "get_abi");
  assert.equal(line?.["usesDb"], false);
  assert.equal(line?.["recorded"], false);
});

test("calls that are not cancelled leave no abort record or abort line", async (t) => {
  const stderr = captureStderr(t);
  const result = await tool("build_txn").run({ to: ADDRESS, value: "0.1" }, { signal: new AbortController().signal });
  assert.equal(result.isError, undefined);
  assert.equal(listToolAborts().length, 0);
  assert.equal(stderr.some((l) => l["event"] === "tool_aborted"), false);
});

test("a failed abort record is logged and never changes the call's result", async (t) => {
  const stderr = captureStderr(t);
  execute("ALTER TABLE tool_aborts RENAME TO tool_aborts_hidden");
  t.after(() => execute("ALTER TABLE tool_aborts_hidden RENAME TO tool_aborts"));

  const { result } = await cancelDuringFetch(t, "get_sol_code", { contract_address: ADDRESS });
  assert.equal(errorOf(result).code, "CANCELLED");
  assert.ok(stderr.some((l) => l["event"] === "tool_abort_record_failed"));
  assert.equal(stderr.find((l) => l["event"] === "tool_aborted")?.["recorded"], "failed");
});

test("recordToolAbort keeps only short plain-string reasons", () => {
  recordToolAbort({ tool: "a", durationMs: 5, reason: "  line one\n  line two  " });
  recordToolAbort({ tool: "b", durationMs: 5, reason: "x".repeat(500) });
  recordToolAbort({ tool: "c", durationMs: 5, reason: new Error("not a string") });
  recordToolAbort({ tool: "d", durationMs: -3, reason: "   " });

  const byTool = new Map(listToolAborts().map((r) => [r.tool, r]));
  assert.equal(byTool.get("a")!.reason, "line one line two");
  assert.equal(byTool.get("b")!.reason!.length, MAX_ABORT_REASON_LENGTH);
  assert.equal(byTool.get("c")!.reason, null);
  assert.equal(byTool.get("d")!.reason, null);
  assert.equal(byTool.get("d")!.durationMs, 0);
});

test("listToolAborts returns newest first, filters by tool and honours the limit", () => {
  recordToolAbort({ tool: "get_sol_code", durationMs: 1, now: 1_000 });
  recordToolAbort({ tool: "resolve", durationMs: 1, now: 2_000 });
  recordToolAbort({ tool: "get_sol_code", durationMs: 1, now: 3_000 });

  assert.deepEqual(listToolAborts().map((r) => r.abortedAt), [3_000, 2_000, 1_000]);
  assert.deepEqual(listToolAborts({ tool: "get_sol_code" }).map((r) => r.abortedAt), [3_000, 1_000]);
  assert.equal(listToolAborts({ limit: 1 }).length, 1);
});
