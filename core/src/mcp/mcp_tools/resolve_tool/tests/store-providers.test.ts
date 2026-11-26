import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  Category,
  EnsProvider,
  PhonebookProvider,
  ResolveError,
  SQLiteResolveStore,
  Source,
  WalletNameProvider,
  normalizeEthereumAddress,
  validateResolveContext,
  type ResolutionCandidate,
} from "../src/index.js";

const ADDRESS_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ADDRESS_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function storeFixture() {
  const directory = mkdtempSync(join(tmpdir(), "resolve-store-"));
  const store = new SQLiteResolveStore(join(directory, "resolve.db"));
  const seed = (name: string, value: string, category: Category) => store.seedPlaceholder({
    userId: "u", sessionId: "s", source: Source.USER,
    placeholderName: name, placeholderValue: value, category, createdAt: new Date(),
  });
  const candidate = (name: string, category: Category, value: string): ResolutionCandidate => ({
    userId: "u", sessionId: "s", source: Source.USER,
    sourcePlaceholder: name, sourceCategory: category,
    resolvedValue: value, resolver: "vault_direct",
  });
  return {
    store, seed, candidate,
    async close() {
      await store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test("session counter continues across resolution calls", async (t) => {
  const f = storeFixture();
  t.after(() => f.close());
  f.seed("<Placeholder_Number1>", "5", Category.NUMBER);
  f.seed("<Placeholder_Number2>", "8", Category.NUMBER);
  const first = await f.store.persistResolutions([f.candidate("<Placeholder_Number1>", Category.NUMBER, "5")]);
  const second = await f.store.persistResolutions([f.candidate("<Placeholder_Number2>", Category.NUMBER, "8")]);
  assert.equal(first.get("<Placeholder_Number1>")?.resolvedPlaceholder, "<Resolved1>");
  assert.equal(second.get("<Placeholder_Number2>")?.resolvedPlaceholder, "<Resolved2>");
});

test("resolution batch rolls back atomically", async (t) => {
  const f = storeFixture();
  t.after(() => f.close());
  f.seed("<Placeholder_Number1>", "5", Category.NUMBER);
  await assert.rejects(() => f.store.persistResolutions([
    f.candidate("<Placeholder_Number1>", Category.NUMBER, "5"),
    f.candidate("<Placeholder_Number2>", Category.NUMBER, "8"),
  ]), (error: unknown) => error instanceof ResolveError && error.code === "PLACEHOLDER_NOT_FOUND");
  assert.equal((await f.store.lookupResolved({
    userId: "u", sessionId: "s", source: Source.USER,
    resolvedNames: new Set(["<Resolved1>"]),
  })).size, 0);
});

test("category mismatch fails closed", async (t) => {
  const f = storeFixture();
  t.after(() => f.close());
  f.seed("<Placeholder_Number1>", "5", Category.NUMBER);
  await assert.rejects(
    () => f.store.persistResolutions([f.candidate("<Placeholder_Number1>", Category.EMAIL_ID, "5")]),
    (error: unknown) => error instanceof ResolveError
      && error.code === "PLACEHOLDER_CATEGORY_MISMATCH",
  );
});

test("rejects invalid resolved placeholder lookups", async (t) => {
  const f = storeFixture();
  t.after(() => f.close());
  await assert.rejects(() => f.store.lookupResolved({
    userId: "u", sessionId: "s", source: Source.USER,
    resolvedNames: new Set(["<Resolved0>"]),
  }), (error: unknown) => error instanceof ResolveError
    && error.code === "INVALID_RESOLVED_PLACEHOLDER");
});

test("enforces placeholder uniqueness inside a session", async (t) => {
  const f = storeFixture();
  t.after(() => f.close());
  f.seed("<Placeholder_Number1>", "5", Category.NUMBER);
  assert.throws(
    () => f.seed("<Placeholder_Number2>", "5", Category.NUMBER),
    (error: unknown) => error instanceof ResolveError && error.code === "PLACEHOLDER_CONFLICT",
  );
});

test("allows the same placeholder name in a different session", async (t) => {
  const f = storeFixture();
  t.after(() => f.close());
  f.seed("<Placeholder_Number1>", "5", Category.NUMBER);
  f.store.seedPlaceholder({
    userId: "u", sessionId: "other", source: Source.USER,
    placeholderName: "<Placeholder_Number1>", placeholderValue: "8",
    category: Category.NUMBER, createdAt: new Date(),
  });
});

test("validates Ethereum address syntax", () => {
  assert.equal(normalizeEthereumAddress(ADDRESS_A.toUpperCase().replace("0X", "0x")), ADDRESS_A);
  assert.equal(normalizeEthereumAddress("0x1234"), null);
  assert.equal(normalizeEthereumAddress(null), null);
});

test("phonebook is case-insensitive and user-scoped", () => {
  const provider = new PhonebookProvider({ u: { Aryan: ADDRESS_A } });
  assert.deepEqual(provider.resolve({
    category: Category.CONTACT_NAME, value: "aryan", userId: "u",
  }), { value: ADDRESS_A, resolver: "phonebook" });
  assert.equal(provider.resolve({
    category: Category.CONTACT_NAME, value: "aryan", userId: "other",
  }), null);
});

test("wallet aliases support contact and Ethereum names", () => {
  const provider = new WalletNameProvider({ u: { main: ADDRESS_B } });
  for (const category of [Category.CONTACT_NAME, Category.ETHEREUM_NAME]) {
    assert.equal(provider.resolve({
      category, value: "MAIN", userId: "u",
    })?.value, ADDRESS_B);
  }
});

test("ENS provider resolves only Ethereum names", async () => {
  const provider = new EnsProvider(async (name) => name === "aryan.eth" ? ADDRESS_A : null);
  assert.equal((await provider.resolve({
    category: Category.ETHEREUM_NAME, value: "aryan.eth", userId: "u",
  }))?.value, ADDRESS_A);
  assert.equal(await provider.resolve({
    category: Category.CONTACT_NAME, value: "aryan.eth", userId: "u",
  }), null);
});

test("ENS provider with viem resolves real on-chain ENS name (vitalik.eth)", async () => {
  const provider = new EnsProvider();
  const result = await provider.resolve({
    category: Category.ETHEREUM_NAME,
    value: "vitalik.eth",
    userId: "u",
  });
  assert.equal(result?.value, "0xd8da6bf26964af9d7eed9e03e53415d37aa96045");
  assert.equal(result?.resolver, "ens");
});

test("ENS provider handles non-existent or unnormalized names safely", async () => {
  const provider = new EnsProvider();
  const nonexistent = await provider.resolve({
    category: Category.ETHEREUM_NAME,
    value: "this-name-definitely-does-not-exist-123456789.eth",
    userId: "u",
  });
  assert.equal(nonexistent, null);

  const invalid = await provider.resolve({
    category: Category.ETHEREUM_NAME,
    value: "invalid..name",
    userId: "u",
  });
  assert.equal(invalid, null);
});

test("validates trusted context", () => {
  assert.deepEqual(validateResolveContext({ userId: "u", sessionId: "s", source: "USER" }), {
    userId: "u", sessionId: "s", source: Source.USER,
  });
  assert.throws(
    () => validateResolveContext({ userId: "u", sessionId: "", source: "USER" }),
    (error: unknown) => error instanceof ResolveError && error.code === "INVALID_RESOLVE_CONTEXT",
  );
  assert.throws(
    () => validateResolveContext({ userId: "u", sessionId: "s", source: "MODEL" }),
    (error: unknown) => error instanceof ResolveError && error.code === "INVALID_SOURCE",
  );
});
