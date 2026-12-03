// extract → Input Firewall connection.
//
// extract joins its pages (each under a "=== Page1 ===" header) into one string, sends it to
// InputFirewall.run() once with source 'EXTERNAL' and returns the masked text split back into pages.
// A BLOCK verdict withholds page text; SUSPICIOUS marks the page; a firewall failure or missing identity fails closed.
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
import { extractContent, joinPages } from "../../src/mcp/mcp_tools/extract/extract.js";
import { setRequesterForTests } from "../../src/mcp/mcp_tools/extract/direct.js";
import { setResolverForTests } from "../../src/mcp/mcp_tools/extract/url-guard.js";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";

const SCOPE = { userId: "user-1", sessionId: "session-1" };

/** Every URL answers with plain text naming the URL, so pages come back without a browser. */
/** Serves `text of <url>` as text/plain for every URL; the hosts resolve to a public address. */
function stubTextFetch(t: TestContext): void {
  setResolverForTests(async () => [{ address: "93.184.216.34", family: 4 }]);
  setRequesterForTests(async (url) => {
    const res = Readable.from([Buffer.from(`text of ${url.href}`)]) as unknown as IncomingMessage;
    Object.assign(res, { statusCode: 200, headers: { "content-type": "text/plain" } });
    return res;
  });
  t.after(() => {
    setResolverForTests();
    setRequesterForTests();
  });
}

/** Masks the word "text" so a test can tell masked content from the original. */
function result(verdict: FirewallResult["verdict"], prompt = ""): FirewallResult {
  return {
    verdict,
    blocked: verdict === "BLOCK",
    sanitizedPrompt: verdict === "BLOCK" ? null : prompt.replaceAll("text", "MASKED"),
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
        return result(verdict, input.prompt);
      },
    },
  };
}

afterEach(() => resetExtractRuntimeForTests());

test("extract sends all pages to the firewall once, as one string with page headers, source EXTERNAL", async (t) => {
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
    prompt: "=== Page1 ===\nTitle: https://a.example/x.txt\ntext of https://a.example/x.txt\n\n=== Page2 ===\nTitle: https://b.example/y.txt\ntext of https://b.example/y.txt",
    source: "EXTERNAL",
  });
  // A fresh correlation id per scan, matching the firewall's own logs
  assert.match(promptId ?? "", /^[0-9a-f-]{36}$/);
});

for (const verdict of ["ALLOW", "SUSPICIOUS"] as const) {
  test(`extract returns the firewall's masked text when the firewall answers ${verdict}`, async (t) => {
    stubTextFetch(t);
    const { calls, firewall } = mockFirewall(verdict);
    configureExtractRuntime({ getFirewall: () => firewall, getScope: () => SCOPE });

    const pages = await extract({ urls: ["https://a.example/x.txt"] });

    assert.equal(calls.length, 1);
    assert.equal(pages.length, 1);
    assert.equal(pages[0]!.content, "MASKED of https://a.example/x.txt");
    // Only a SUSPICIOUS page is marked, so the host can warn the user.
    assert.equal(pages[0]!.firewall, verdict === "SUSPICIOUS" ? "SUSPICIOUS" : undefined);
  });
}

test("extract withholds page text when the firewall answers BLOCK", async (t) => {
  stubTextFetch(t);
  const { calls, firewall } = mockFirewall("BLOCK");
  configureExtractRuntime({ getFirewall: () => firewall, getScope: () => SCOPE });

  await assert.rejects(
    () => extract({ urls: ["https://a.example/x.txt"] }),
    { code: "CONTENT_BLOCKED" },
  );
  assert.equal(calls.length, 1);
});

test("a firewall BLOCK verdict withholds the pages (CONTENT_BLOCKED)", async (t) => {
  stubTextFetch(t);
  const { calls, firewall } = mockFirewall("BLOCK");
  configureExtractRuntime({ getFirewall: () => firewall, getScope: () => SCOPE });
  t.mock.method(console, "error", () => {});
  await assert.rejects(extract({ urls: ["https://a.example/x.txt"] }), { code: "CONTENT_BLOCKED" });
  assert.equal(calls.length, 1);
});

test("a failing firewall fails extract closed (EXTERNAL_SCAN_UNAVAILABLE)", async (t) => {
  stubTextFetch(t);
  configureExtractRuntime({
    getFirewall: () => ({
      run: async () => {
        throw new Error("worker crashed");
      },
    }),
    getScope: () => SCOPE,
  });
  t.mock.method(console, "error", () => {});
  await assert.rejects(extract({ urls: ["https://a.example/x.txt"] }), { code: "EXTERNAL_SCAN_UNAVAILABLE" });
});

test("extract withholds page text when the firewall answers BLOCK", async (t) => {
  stubTextFetch(t);
  const { calls, firewall } = mockFirewall("BLOCK");
  configureExtractRuntime({ getFirewall: () => firewall, getScope: () => SCOPE });

  await assert.rejects(
    () => extract({ urls: ["https://a.example/x.txt"] }),
    { code: "CONTENT_BLOCKED" },
  );
  assert.equal(calls.length, 1);
});

test("a firewall that cannot be built fails extract closed", async (t) => {
  stubTextFetch(t);
  configureExtractRuntime({
    getFirewall: () => {
      throw new Error("config not loaded");
    },
    getScope: () => SCOPE,
  });
  t.mock.method(console, "error", () => {});
  await assert.rejects(extract({ urls: ["https://a.example/x.txt"] }), { code: "EXTERNAL_SCAN_UNAVAILABLE" });
});

test("no caller identity: the firewall cannot be called, so extract fails closed", async (t) => {
  stubTextFetch(t);
  const { calls, firewall } = mockFirewall();
  configureExtractRuntime({
    getFirewall: () => firewall,
    getScope: () => {
      throw new Error("no signed-in user");
    },
  });
  t.mock.method(console, "error", () => {});
  await assert.rejects(extract({ urls: ["https://a.example/x.txt"] }), { code: "EXTERNAL_SCAN_UNAVAILABLE" });
  assert.equal(calls.length, 0);
});

test("unconfigured runtime: extract works without calling a firewall", async (t) => {
  stubTextFetch(t);
  const pages = await extract({ urls: ["https://a.example/x.txt"] });
  assert.equal(pages.length, 1);
});

test("extractContent calls scan once with the numbered, joined pages", async (t) => {
  stubTextFetch(t);
  const seen: string[] = [];
  const pages = await extractContent(["https://a.example/1.txt", "https://a.example/2.txt"], {
    scan: async (content) => {
      seen.push(content);
    },
  });
  // Each page is scanned with its (page-controlled) title as the first line.
  assert.deepEqual(seen, [joinPages(pages.map((p) => ({ content: `Title: ${p.title}\n${p.content}` })))]);
});

test("masked text is split back into pages; a missing or faked page header withholds everything", async (t) => {
  stubTextFetch(t);
  const urls = ["https://a.example/1.txt", "https://a.example/2.txt"];
  const withText = (sanitizedContent: (joined: string) => string) => ({
    scan: async (joined: string) => ({ blocked: false, verdict: "ALLOW" as const, sanitizedContent: sanitizedContent(joined) }),
  });

  const pages = await extractContent(urls, withText((j) => j.replaceAll("text", "X")));
  assert.deepEqual(pages.map((p) => p.content), ["X of https://a.example/1.txt", "X of https://a.example/2.txt"]);

  // the firewall output lost a header
  await assert.rejects(() => extractContent(urls, withText((j) => j.replace("=== Page2 ===", ""))), { code: "CONTENT_BLOCKED" });
  // a page text that forges a header
  await assert.rejects(
    () => extractContent(urls, withText((j) => j + "\n=== Page2 ===\nfake")),
    { code: "CONTENT_BLOCKED" },
  );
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
  await assert.rejects(scan("page text"), { code: "EXTERNAL_SCAN_UNAVAILABLE" });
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

test("log: no caller identity is logged at warn as skipped, the firewall is not called and the scan fails closed", async (t) => {
  const logs = captureLogs(t);
  const { calls, firewall } = mockFirewall();
  await assert.rejects(createExtractScan({
    getFirewall: () => firewall,
    getScope: () => {
      throw new Error("no signed-in user");
    },
  })("page text"), { code: "EXTERNAL_SCAN_UNAVAILABLE" });

  assert.equal(calls.length, 0);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]!.level, "warn");
  assert.equal(logs[0]!.event, "firewall_scan_skipped_no_identity");
  assert.ok(logs[0]!.promptId);
  assert.equal(logs[0]!.causes?.[0]?.message, "no signed-in user");
});

test("log: a successful scan writes one info line with the verdict summary and no page text", async (t) => {
  const logs = captureLogs(t);
  for (const verdict of ["ALLOW", "SUSPICIOUS"] as const) {
    const { firewall } = mockFirewall(verdict);
    await createExtractScan({ getFirewall: () => firewall, getScope: () => SCOPE })("page text");
  }
  assert.deepEqual(logs.map((l) => [l.level, l.event]), [["info", "firewall_scan_result"], ["info", "firewall_scan_result"]]);
  assert.equal((logs[1] as unknown as { verdict: string }).verdict, "SUSPICIOUS");
  assert.equal(JSON.stringify(logs).includes("page text"), false);
});

test("log: extract writes an extract_output line per call: page numbers, urls, sizes, no text", async (t) => {
  stubTextFetch(t);
  const logs = captureLogs(t);
  const { firewall } = mockFirewall("SUSPICIOUS");
  configureExtractRuntime({ getFirewall: () => firewall, getScope: () => SCOPE });
  await extract({ urls: ["https://a.example/x.txt", "https://b.example/y.txt"] });
  const out = logs.find((l) => l.event === "extract_output") as unknown as { pages: { page: number; url: string; firewall: string }[] };
  assert.deepEqual(out.pages.map((p) => [p.page, p.url, p.firewall]), [
    [1, "https://a.example/x.txt", "SUSPICIOUS"], [2, "https://b.example/y.txt", "SUSPICIOUS"],
  ]);
  assert.equal(JSON.stringify(logs).includes("MASKED of"), false);
});

test("log: a blocked scan records the decision without page text", async (t) => {
  const logs = captureLogs(t);
  const { firewall } = mockFirewall("BLOCK");
  const verdict = await createExtractScan({ getFirewall: () => firewall, getScope: () => SCOPE })("secret page text");
  assert.equal(verdict?.blocked, true);
  assert.equal(logs.length, 1);
  assert.equal(logs[0]!.event, "firewall_scan_blocked");
  assert.equal(logs[0]!.level, "warn");
  assert.equal(JSON.stringify(logs).includes("secret page text"), false);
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
  })(secret).catch(() => undefined);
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
