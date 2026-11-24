import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { parseSiweMessage } from "viem/siwe";

import { sessionFits, sessionStore, signIn, SignInError, type AuthSession } from "../session";

const ADDRESS = "0xC2a3B81CBe2A94Fc61fe6aeD0DD49c0aaD31B9Cf" as const;

function server(options: { chainIds?: number[]; loginStatus?: number; loginBody?: unknown } = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetch = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    if (url.endsWith("/auth/nonce")) {
      return new Response(JSON.stringify({ nonce: "abcdef1234567890", domain: "localhost:5173", chainIds: options.chainIds ?? [31337] }));
    }
    return new Response(
      JSON.stringify(options.loginBody ?? { token: "tok", expiresAt: 2_000_000_000_000, address: ADDRESS, chainId: 31337 }),
      { status: options.loginStatus ?? 200 },
    );
  }) as unknown as typeof globalThis.fetch;
  return { calls, fetch };
}

test("sign-in: the wallet signs a SIWE message with the server's domain and nonce; the token comes back", async () => {
  const { calls, fetch } = server();
  const signed: string[] = [];
  const session = await signIn({
    apiUrl: "/api",
    address: ADDRESS,
    chainId: 31337,
    origin: "http://localhost:5173",
    fetch,
    signMessage: async (message) => {
      signed.push(message);
      return "0xabcd";
    },
  });
  assert.deepEqual(session, { token: "tok", expiresAt: 2_000_000_000_000, address: ADDRESS, chainId: 31337 });

  const fields = parseSiweMessage(signed[0]!);
  assert.equal(fields.domain, "localhost:5173");
  assert.equal(fields.nonce, "abcdef1234567890");
  assert.equal(fields.chainId, 31337);
  assert.equal(fields.address, ADDRESS);
  assert.equal(fields.uri, "http://localhost:5173");

  assert.equal(calls[1]!.url, "/api/auth/login");
  assert.equal(calls[1]!.init.method, "POST");
  assert.deepEqual(JSON.parse(String(calls[1]!.init.body)), { message: signed[0], signature: "0xabcd", accountType: "eoa" });
});

test("sign-in on a chain the server does not accept fails before asking the wallet", async () => {
  const { fetch } = server({ chainIds: [1] });
  let asked = false;
  await assert.rejects(
    signIn({ apiUrl: "/api", address: ADDRESS, chainId: 31337, origin: "http://x", fetch, signMessage: async () => { asked = true; return "0x00"; } }),
    (error: unknown) => error instanceof SignInError && error.code === "CHAIN_NOT_ALLOWED",
  );
  assert.equal(asked, false);
});

test("a refused login reports the server's code", async () => {
  const { fetch } = server({ loginStatus: 401, loginBody: { code: "SIGNATURE_INVALID", message: "SIGNATURE_INVALID" } });
  await assert.rejects(
    signIn({ apiUrl: "/api", address: ADDRESS, chainId: 31337, origin: "http://x", fetch, signMessage: async () => "0x00" }),
    (error: unknown) => error instanceof SignInError && error.code === "SIGNATURE_INVALID",
  );
});

test("a session counts only for the same wallet and while it has not expired", () => {
  const session = { token: "t", expiresAt: 10_000_000, address: ADDRESS, chainId: 31337 };
  assert.equal(sessionFits(session, ADDRESS.toLowerCase(), undefined, 1_000), true);
  assert.equal(sessionFits(session, ADDRESS.toLowerCase(), 31337, 1_000), true);
  assert.equal(sessionFits(session, ADDRESS.toLowerCase(), 1, 1_000), false);
  assert.equal(sessionFits(session, "0x0000000000000000000000000000000000000001", undefined, 1_000), false);
  assert.equal(sessionFits(session, ADDRESS, undefined, 10_000_000), false);
  assert.equal(sessionFits(undefined, ADDRESS, undefined, 1_000), false);
});

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() {
      return values.size;
    },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => values.delete(key),
    setItem: (key, value) => values.set(key, value),
  };
}

test("the connected wallet becomes the active session for shared API calls", () => {
  vi.stubGlobal("window", {
    localStorage: memoryStorage(),
    sessionStorage: memoryStorage(),
  });
  try {
    const first: AuthSession = {
      token: "first",
      expiresAt: Date.now() + 60_000,
      address: ADDRESS,
      chainId: 31337,
    };
    const second: AuthSession = {
      token: "second",
      expiresAt: Date.now() + 60_000,
      address: "0x0000000000000000000000000000000000000002",
      chainId: 31337,
    };

    sessionStore.save(first);
    sessionStore.save(second);
    assert.equal(sessionStore.load()?.token, "second");

    assert.equal(sessionStore.activate(first.address)?.token, "first");
    assert.equal(sessionStore.load()?.token, "first");

    sessionStore.clear(first.address);
    assert.equal(sessionStore.load(), undefined);
    assert.equal(sessionStore.load(second.address)?.token, "second");
  } finally {
    vi.unstubAllGlobals();
  }
});

test("multi-chain session switching allows switching networks without losing session", () => {
  vi.stubGlobal("window", {
    localStorage: memoryStorage(),
    sessionStorage: memoryStorage(),
  });
  try {
    const sepoliaSession: AuthSession = {
      token: "tok_sepolia",
      expiresAt: Date.now() + 60_000,
      address: ADDRESS,
      chainId: 11155111,
    };
    const mainnetSession: AuthSession = {
      token: "tok_mainnet",
      expiresAt: Date.now() + 60_000,
      address: ADDRESS,
      chainId: 1,
    };

    sessionStore.save(sepoliaSession);
    assert.equal(sessionStore.load(ADDRESS, 11155111)?.token, "tok_sepolia");

    // Switching to mainnet returns undefined if not signed in yet
    assert.equal(sessionStore.load(ADDRESS, 1), undefined);

    // Save mainnet session
    sessionStore.save(mainnetSession);
    assert.equal(sessionStore.load(ADDRESS, 1)?.token, "tok_mainnet");

    // Switching network back to Sepolia recalls Sepolia token without signing in again
    assert.equal(sessionStore.activate(ADDRESS, 11155111)?.token, "tok_sepolia");
    assert.equal(sessionStore.load()?.token, "tok_sepolia");

    // Activating mainnet switches to mainnet token
    assert.equal(sessionStore.activate(ADDRESS, 1)?.token, "tok_mainnet");
    assert.equal(sessionStore.load()?.token, "tok_mainnet");
  } finally {
    vi.unstubAllGlobals();
  }
});
