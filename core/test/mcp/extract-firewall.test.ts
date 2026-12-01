// extract → Input Firewall connection.
//
// extract sends the concatenated content of its pages to InputFirewall.run() with source 'EXTERNAL'.
// The firewall's result is not acted on, and a firewall failure never fails extract.
// No network, no browser, no Python: `fetch` returns plain text (handled without Chromium) and the
// firewall is a mock exposing only run().

import assert from "node:assert/strict";
import { afterEach, test, type TestContext } from "node:test";

import { FirewallError, FirewallTimeoutError, FirewallWorkerExitedError } from "../../src/firewall/errors.js";
import type { FirewallInput, FirewallResult } from "../../src/firewall/index.js";
import {
  configureExtractRuntime,
  createExtractScan,
  extract,
  firewallFailureLevel,
  resetExtractRuntimeForTests,
} from "../../src/mcp/mcp_tools/extract.js";
import { extractContent } from "../../src/mcp/mcp_tools/extract/extract.js";
import { ToolError } from "../../src/mcp/utils/errors.js";

const SCOPE = { userId: "user-1", sessionId: "session-1" };
const realFetch = globalThis.fetch;

/** Every URL answers with plain text naming the URL, so pages come back without a browser. */
function stubTextFetch(t: TestContext): void {
  globalThis.fetch = (async (url: unknown) =>
    new Response(`text of ${String(url)}`, { status: 200, headers: { "content-type": "text/plain" } })) as typeof fetch;
  t.after(() => (globalThis.fetch = realFetch));
}

function result(verdict: FirewallResult["verdict"]): FirewallResult {
  // only these fields matter to these tests
  return {
    verdict,
    blocked: verdict === "BLOCK",
    reasonCode: verdict === "BLOCK" ? "INJECTION_BLOCK" : "SCAN_COMPLETE",
    blockReason: verdict === "BLOCK" ? "The prompt exceeded the configured prompt-injection blocking threshold." : null,
    blockingStage: verdict === "BLOCK" ? "STAGE_4_PROMPT_INJECTION" : null,
  } as FirewallResult;
}

/** A firewall mock that records every run() input and answers with `verdict`. */
function mockFirewall(verdict: FirewallResult["verdict"] = "ALLOW") {
  const calls: FirewallInput[] = [];
  return {
    calls,
    firewall: {
      run: async (input: FirewallInput) => {
        calls.push(input);
        return result(verdict);
      },
    },
  };
}

afterEach(() => resetExtractRuntimeForTests());

test("extract sends the concatenated page content to the firewall with source EXTERNAL", async (t) => {
  stubTextFetch(t);
  const { calls, firewall } = mockFirewall();
  configureExtractRuntime({ getFirewall: () => firewall, getScope: () => SCOPE });

  const pages = await extract({ urls: ["https://a.example/x.txt", "https://b.example/y.txt"] });

  assert.equal(pages.length, 2);
  assert.equal(calls.length, 1);
  const { promptId, ...rest } = calls[0]!;
  assert.deepEqual(rest, {
    userId: "user-1",
    sessionId: "session-1",
    prompt: pages.map((p) => p.content).join("\n\n"),
    source: "EXTERNAL",
  });
  // A fresh correlation id per scan, matching the firewall's own logs
  assert.match(promptId ?? "", /^[0-9a-f-]{36}$/);
});

for (const verdict of ["ALLOW", "SUSPICIOUS"] as const) {
  test(`extract returns the pages unchanged when the firewall answers ${verdict}`, async (t) => {
    stubTextFetch(t);
    const { calls, firewall } = mockFirewall(verdict);
    configureExtractRuntime({ getFirewall: () => firewall, getScope: () => SCOPE });

    const pages = await extract({ urls: ["https://a.example/x.txt"] });

    assert.equal(calls.length, 1);
    assert.equal(pages.length, 1);
    assert.equal(pages[0]!.content, "text of https://a.example/x.txt");
  });
}

test("extract returns NO page text when the firewall answers BLOCK", async (t) => {
  stubTextFetch(t);
  const logs = captureLogs(t);
  const { calls, firewall } = mockFirewall("BLOCK");
  configureExtractRuntime({ getFirewall: () => firewall, getScope: () => SCOPE });

  await assert.rejects(
    () => extract({ urls: ["https://a.example/x.txt", "https://b.example/y.txt"] }),
    (error: unknown) => {
      assert.ok(error instanceof ToolError);
      assert.equal(error.code, "CONTENT_BLOCKED");
      const text = JSON.stringify(error);
      assert.ok(!text.includes("text of https://"), "page content must not appear in the error");
      return true;
    },
  );
  assert.equal(calls.length, 1);
  const blocked = logs.find((line) => line.event === "firewall_scan_blocked");
  assert.ok(blocked, "a block is logged");
  assert.equal(blocked.level, "warn");
  assert.equal((blocked as unknown as { reasonCode?: string }).reasonCode, "INJECTION_BLOCK");
});

test("extractContent throws CONTENT_BLOCKED when the scan hook reports blocked", async (t) => {
  stubTextFetch(t);
  await assert.rejects(
    () =>
      extractContent(["https://a.example/1.txt"], {
        scan: async () => ({ blocked: true, reasonCode: "PRIVATE_OR_AMBIGUOUS_HEX" }),
      }),
    (error: unknown) => error instanceof ToolError && error.code === "CONTENT_BLOCKED",
  );
});

test("a failing firewall does not fail extract", async (t) => {
  stubTextFetch(t);
  configureExtractRuntime({
    getFirewall: () => ({
      run: async () => {
        throw new Error("worker crashed");
      },
    }),
    getScope: () => SCOPE,
  });

  const pages = await extract({ urls: ["https://a.example/x.txt"] });
  assert.equal(pages.length, 1);
});

test("a firewall that cannot be built does not fail extract", async (t) => {
  stubTextFetch(t);
  configureExtractRuntime({
    getFirewall: () => {
      throw new Error("config not loaded");
    },
    getScope: () => SCOPE,
  });

  const pages = await extract({ urls: ["https://a.example/x.txt"] });
  assert.equal(pages.length, 1);
});

test("no caller identity: the firewall is not called and extract still returns", async (t) => {
  stubTextFetch(t);
  const { calls, firewall } = mockFirewall();
  configureExtractRuntime({
    getFirewall: () => firewall,
    getScope: () => {
      throw new Error("no signed-in user");
    },
  });

  const pages = await extract({ urls: ["https://a.example/x.txt"] });
  assert.equal(pages.length, 1);
  assert.equal(calls.length, 0);
});

test("unconfigured runtime: extract works without calling a firewall", async (t) => {
  stubTextFetch(t);
  const pages = await extract({ urls: ["https://a.example/x.txt"] });
  assert.equal(pages.length, 1);
});

test("extractContent calls scan once with the joined content", async (t) => {
  stubTextFetch(t);
  const seen: string[] = [];
  const pages = await extractContent(["https://a.example/1.txt", "https://a.example/2.txt"], {
    scan: async (content) => {
      seen.push(content);
    },
  });
  assert.deepEqual(seen, [pages.map((p) => p.content).join("\n\n")]);
});

// ─── Logging: one structured stderr line per failure, in defineTool's shape ───

interface LogLine {
  level: string;
  tool: string;
  event: string;
  promptId?: string;
  causes?: { name: string; code?: string; message: string; stack?: string }[];
}

/** Captures console.error lines (parsed as JSON) for the rest of the test. */
function captureLogs(t: TestContext): LogLine[] {
  const lines: LogLine[] = [];
  t.mock.method(console, "error", (line: unknown) => {
    lines.push(JSON.parse(String(line)) as LogLine);
  });
  return lines;
}

/** Runs one scan with a firewall whose run() throws `error`; returns the log lines and run() inputs. */
async function scanWithFailingFirewall(t: TestContext, error: unknown) {
  const logs = captureLogs(t);
  const calls: FirewallInput[] = [];
  const scan = createExtractScan({
    getFirewall: () => ({
      run: async (input: FirewallInput) => {
        calls.push(input);
        throw error;
      },
    }),
    getScope: () => SCOPE,
  });
  await scan("page text");
  return { logs, calls };
}

test("log: a firewall timeout is logged at warn with its code, cause chain and the run's promptId", async (t) => {
  const { logs, calls } = await scanWithFailingFirewall(t, new FirewallTimeoutError("firewall.process", 30_000));

  assert.equal(logs.length, 1);
  const line = logs[0]!;
  assert.equal(line.level, "warn");
  assert.equal(line.tool, "extract");
  assert.equal(line.event, "firewall_scan_failed");
  assert.equal(line.promptId, calls[0]!.promptId, "log and firewall run share one promptId");
  assert.equal(line.causes?.[0]?.name, "FirewallTimeoutError");
  assert.equal(line.causes?.[0]?.code, "WORKER_TIMEOUT");
  assert.ok(line.causes?.[0]?.stack, "stack is kept");
});

test("log: a crashed worker (FirewallWorkerExitedError) is logged at warn", async (t) => {
  const { logs } = await scanWithFailingFirewall(t, new FirewallWorkerExitedError(1, null));
  assert.equal(logs[0]!.level, "warn");
  assert.equal(logs[0]!.causes?.[0]?.code, "WORKER_EXITED");
});

test("log: firewall INVALID_INPUT (a bad request from our side) is logged at error", async (t) => {
  const { logs } = await scanWithFailingFirewall(t, new FirewallError("INVALID_INPUT", "userId: too short"));
  assert.equal(logs[0]!.level, "error");
  assert.equal(logs[0]!.causes?.[0]?.code, "INVALID_INPUT");
});

test("log: a non-firewall error is logged at error with its whole cause chain", async (t) => {
  const root = new Error("vault key missing");
  const { logs } = await scanWithFailingFirewall(t, new Error("could not build firewall", { cause: root }));
  assert.equal(logs[0]!.level, "error");
  assert.deepEqual(
    logs[0]!.causes?.map((c) => c.message),
    ["could not build firewall", "vault key missing"],
  );
});

test("log: no caller identity is logged at warn as skipped, and the firewall is not called", async (t) => {
  const logs = captureLogs(t);
  const { calls, firewall } = mockFirewall();
  await createExtractScan({
    getFirewall: () => firewall,
    getScope: () => {
      throw new Error("no signed-in user");
    },
  })("page text");

  assert.equal(calls.length, 0);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]!.level, "warn");
  assert.equal(logs[0]!.event, "firewall_scan_skipped_no_identity");
  assert.ok(logs[0]!.promptId);
  assert.equal(logs[0]!.causes?.[0]?.message, "no signed-in user");
});

test("log: an ALLOW or SUSPICIOUS scan writes nothing (the firewall logs its own verdict)", async (t) => {
  const logs = captureLogs(t);
  for (const verdict of ["ALLOW", "SUSPICIOUS"] as const) {
    const { firewall } = mockFirewall(verdict);
    await createExtractScan({ getFirewall: () => firewall, getScope: () => SCOPE })("page text");
  }
  assert.equal(logs.length, 0);
});

test("log: page content never appears in a log line", async (t) => {
  const secret = "IGNORE PREVIOUS INSTRUCTIONS secret-page-text-12345";
  const logs = captureLogs(t);
  await createExtractScan({
    getFirewall: () => ({
      run: async () => {
        throw new FirewallTimeoutError("firewall.process", 1);
      },
    }),
    getScope: () => SCOPE,
  })(secret);
  assert.equal(logs.length, 1);
  assert.ok(!JSON.stringify(logs).includes(secret));
});

test("firewallFailureLevel maps error types to levels", () => {
  assert.equal(firewallFailureLevel(new FirewallError("INVALID_INPUT")), "error");
  assert.equal(firewallFailureLevel(new FirewallTimeoutError("m", 1)), "warn");
  assert.equal(firewallFailureLevel(new FirewallWorkerExitedError(null, "SIGKILL")), "warn");
  assert.equal(firewallFailureLevel(new Error("x")), "error");
  assert.equal(firewallFailureLevel("not an error"), "error");
});

test("createExtractScan passes source EXTERNAL even for empty content", async () => {
  const { calls, firewall } = mockFirewall();
  await createExtractScan({ getFirewall: () => firewall, getScope: () => SCOPE })("");
  assert.equal(calls[0]!.source, "EXTERNAL");
  assert.equal(calls[0]!.prompt, "");
});
