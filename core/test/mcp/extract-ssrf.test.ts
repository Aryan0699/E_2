/**
 * extract URL firewall (SSRF): address classification, URL checks, redirects, DNS rebinding and the
 * test-only allowlist. No network: DNS and single HTTP hops are stubbed through the test seams.
 */
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { afterEach, test } from "node:test";
import { ToolError } from "../../src/mcp/utils/errors.js";
import { extractContent } from "../../src/mcp/mcp_tools/extract/extract.js";
import { guardedFetch, setRequesterForTests } from "../../src/mcp/mcp_tools/extract/direct.js";
import {
  assertUrlAllowed,
  guardedLookup,
  isBlockedAddress,
  setResolverForTests,
} from "../../src/mcp/mcp_tools/extract/url-guard.js";

const PUBLIC = [{ address: "93.184.216.34", family: 4 }];

afterEach(() => {
  setResolverForTests();
  setRequesterForTests();
  delete process.env.EXTRACT_ALLOWED_HOSTS;
});

const isCode = (code: string) => (e: unknown) => e instanceof ToolError && e.code === code;

function reply(status: number, headers: Record<string, string>, body = ""): IncomingMessage {
  const res = Readable.from([Buffer.from(body)]) as unknown as IncomingMessage;
  Object.assign(res, { statusCode: status, headers });
  return res;
}

test("blocked addresses: loopback, private, link-local/metadata, CGNAT, reserved, IPv6 local and mapped forms", () => {
  for (const ip of [
    "127.0.0.1", "127.255.255.254", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1",
    "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1",
    "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "ff02::1", "2001:db8::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:169.254.169.254", "64:ff9b::a9fe:a9fe", "2002:7f00:1::",
    "not-an-ip",
  ]) {
    assert.equal(isBlockedAddress(ip), true, `${ip} must be blocked`);
  }
});

test("public addresses are allowed", () => {
  for (const ip of ["8.8.8.8", "93.184.216.34", "172.32.0.1", "100.128.0.1", "2606:4700::1111", "::ffff:8.8.8.8", "2002:0808:0808::"]) {
    assert.equal(isBlockedAddress(ip), false, `${ip} must be allowed`);
  }
});

test("URL forms that point inside are refused before any request", async () => {
  setResolverForTests(async () => PUBLIC);
  for (const raw of [
    "http://127.0.0.1:8787/health",
    "http://2130706433/", // 127.0.0.1 as one number
    "http://0x7f.0.0.1/",
    "http://[::1]/",
    "http://[::ffff:127.0.0.1]/",
    "http://169.254.169.254/latest/meta-data/",
    "http://localhost/",
    "http://metadata.google.internal/",
    "http://printer.local/",
    "http://user:pass@example.com/",
    "http://example.com:22/",
    "http://example.com:6379/",
  ]) {
    await assert.rejects(assertUrlAllowed(new URL(raw), "urls"), isCode("URL_NOT_ALLOWED"), raw);
  }
  await assert.rejects(assertUrlAllowed(new URL("file:///etc/passwd"), "urls"), isCode("INVALID_INPUT"));
  await assert.rejects(assertUrlAllowed(new URL("gopher://example.com/"), "urls"), isCode("INVALID_INPUT"));
});

test("a host is refused when ANY of its addresses is internal", async () => {
  setResolverForTests(async () => [...PUBLIC, { address: "10.0.0.5", family: 4 }]);
  await assert.rejects(assertUrlAllowed(new URL("https://mixed.example/"), "urls"), isCode("URL_NOT_ALLOWED"));
  setResolverForTests(async () => [{ address: "::1", family: 6 }]);
  await assert.rejects(assertUrlAllowed(new URL("https://v6.example/"), "urls"), isCode("URL_NOT_ALLOWED"));
});

test("public hosts on normal ports pass", async () => {
  setResolverForTests(async () => PUBLIC);
  for (const raw of ["https://example.com/", "http://example.com:8080/x", "https://example.com:8443/"]) {
    await assertUrlAllowed(new URL(raw), "urls");
  }
});

test("extract of a localhost URL fails with URL_NOT_ALLOWED and makes no request", async () => {
  let requests = 0;
  setRequesterForTests(async () => {
    requests++;
    return reply(200, { "content-type": "text/plain" }, "secret");
  });
  await assert.rejects(extractContent(["http://127.0.0.1:8787/health"]), isCode("URL_NOT_ALLOWED"));
  await assert.rejects(extractContent(["http://169.254.169.254/latest/meta-data/iam/"]), isCode("URL_NOT_ALLOWED"));
  assert.equal(requests, 0);
});

test("a redirect to an internal address is not followed", async () => {
  setResolverForTests(async () => PUBLIC);
  const seen: string[] = [];
  setRequesterForTests(async (url) => {
    seen.push(url.href);
    return reply(302, { location: "http://169.254.169.254/latest/meta-data/" });
  });
  await assert.rejects(extractContent(["https://public.example/start"]), isCode("URL_NOT_ALLOWED"));
  assert.deepEqual(seen, ["https://public.example/start"], "the internal hop was never requested");
});

test("a redirect to a host that resolves internally is not followed", async () => {
  setResolverForTests(async (host) => (host === "evil.example" ? [{ address: "127.0.0.1", family: 4 }] : PUBLIC));
  const seen: string[] = [];
  setRequesterForTests(async (url) => {
    seen.push(url.host);
    return reply(301, { location: "https://evil.example/admin" });
  });
  await assert.rejects(guardedFetch("https://public.example/", AbortSignal.timeout(5_000)), isCode("URL_NOT_ALLOWED"));
  assert.deepEqual(seen, ["public.example"]);
});

test("public redirects are followed (with a hop limit)", async () => {
  setResolverForTests(async () => PUBLIC);
  setRequesterForTests(async (url) =>
    url.pathname === "/final" ? reply(200, { "content-type": "text/plain" }, "ok") : reply(302, { location: "/final" }),
  );
  const res = await guardedFetch("https://public.example/start", AbortSignal.timeout(5_000));
  assert.equal(res.url, "https://public.example/final");
  assert.equal(await res.text(), "ok");

  setRequesterForTests(async () => reply(302, { location: "/loop" }));
  await assert.rejects(guardedFetch("https://public.example/loop", AbortSignal.timeout(5_000)), isCode("UPSTREAM_ERROR"));
});

test("DNS rebinding: the connect-time lookup refuses an address that changed to internal", async () => {
  let calls = 0;
  setResolverForTests(async () => (++calls === 1 ? PUBLIC : [{ address: "127.0.0.1", family: 4 }]));
  // Real HTTP request path: the URL check sees the public address, the socket lookup sees loopback
  await assert.rejects(guardedFetch("http://rebind.example/", AbortSignal.timeout(5_000)), isCode("URL_NOT_ALLOWED"));
  assert.equal(calls, 2);
});

test("guardedLookup returns only validated addresses", async () => {
  setResolverForTests(async () => PUBLIC);
  const ok = await new Promise<unknown>((resolve) => guardedLookup(false)("x", { all: true }, (err, addrs) => resolve(err ?? addrs)));
  assert.deepEqual(ok, PUBLIC);
  setResolverForTests(async () => [{ address: "169.254.169.254", family: 4 }]);
  const err = await new Promise<NodeJS.ErrnoException>((resolve) =>
    guardedLookup(false)("x", {}, (e) => resolve(e as NodeJS.ErrnoException)),
  );
  assert.equal(err.code, "EXTRACT_URL_NOT_ALLOWED");
});

test("EXTRACT_ALLOWED_HOSTS lets only the exact test host:port through", async () => {
  process.env.EXTRACT_ALLOWED_HOSTS = "127.0.0.1:8787";
  await assertUrlAllowed(new URL("http://127.0.0.1:8787/pages/invoice.html"), "urls");
  await assert.rejects(assertUrlAllowed(new URL("http://127.0.0.1:8788/"), "urls"), isCode("URL_NOT_ALLOWED"));
  await assert.rejects(assertUrlAllowed(new URL("http://169.254.169.254/"), "urls"), isCode("URL_NOT_ALLOWED"));
});
