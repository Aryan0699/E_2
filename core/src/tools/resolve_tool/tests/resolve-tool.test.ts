import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  Category,
  PhonebookProvider,
  ResolveTool,
  SQLiteResolveStore,
  Source,
  type PlaceholderRecord,
  type ResolveContext,
  type ResolutionProvider,
} from "../src/index.js";

const ADDRESS_A = "0x1111111111111111111111111111111111111111";

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "resolve-tool-"));
  const store = new SQLiteResolveStore(join(directory, "resolve.db"));
  const context: ResolveContext = { userId: "user-1", sessionId: "session-1", source: Source.USER };
  return {
    store,
    context,
    seed(name: string, value: string, category: Category, overrides: Partial<PlaceholderRecord> = {}) {
      store.seedPlaceholder({
        userId: "user-1",
        sessionId: "session-1",
        source: Source.USER,
        placeholderName: name,
        placeholderValue: value,
        category,
        createdAt: new Date(),
        ...overrides,
      });
    },
    async close() {
      await store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test("resolves placeholders created across prompts by session", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  f.seed("<Number1>", "5", Category.NUMBER);
  f.seed("<Contact_name1>", "Aryan", Category.CONTACT_NAME);
  const tool = new ResolveTool(f.store, {
    providers: [new PhonebookProvider({ "user-1": { Aryan: ADDRESS_A } })],
  });
  const result = await tool.call({
    prompt: "Send <Number1> ETH to <Contact_name1>",
    otherInfo: null,
  }, f.context);
  assert.equal(result.status, "SUCCESS");
  assert.equal(result.resolvedPrompt, "Send <Resolved1> ETH to <Resolved2>");
});

test("resolves direct categories without a provider", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const entries: Array<[string, string, Category]> = [
    ["<Number1>", "5", Category.NUMBER],
    ["<Phone_number1>", "+919999999999", Category.PHONE_NUMBER],
    ["<Email_id1>", "a@example.com", Category.EMAIL_ID],
    ["<Public_address1>", ADDRESS_A, Category.PUBLIC_ADDRESS],
    ["<Transaction_hash1>", `0x${"a".repeat(64)}`, Category.TRANSACTION_HASH],
  ];
  for (const entry of entries) f.seed(...entry);
  const result = await new ResolveTool(f.store).call({
    prompt: entries.map(([name]) => name).join(" "), otherInfo: null,
  }, f.context);
  assert.equal(result.status, "SUCCESS");
  assert.equal(result.resolutions.length, 5);
  assert.ok(result.resolutions.every((item) => item.resolver === "vault_direct"));
});

test("returns unresolved when contact has no trusted provider", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  f.seed("<Contact_name1>", "Aryan", Category.CONTACT_NAME);
  const result = await new ResolveTool(f.store).call({
    prompt: "to <Contact_name1>", otherInfo: null,
  }, f.context);
  assert.equal(result.status, "UNRESOLVED");
  assert.equal(result.unresolved[0]?.reason, "NO_TRUSTED_RESOLUTION");
});

test("contains provider failures and tries fallback providers", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  f.seed("<Contact_name1>", "Aryan", Category.CONTACT_NAME);
  const broken: ResolutionProvider = { resolve: () => { throw new Error("offline"); } };
  const tool = new ResolveTool(f.store, {
    providers: [broken, new PhonebookProvider({ "user-1": { Aryan: ADDRESS_A } })],
  });
  const result = await tool.call({ prompt: "<Contact_name1>", otherInfo: null }, f.context);
  assert.equal(result.status, "SUCCESS");
});

test("reports provider error when every provider fails", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  f.seed("<Contact_name1>", "Aryan", Category.CONTACT_NAME);
  const broken: ResolutionProvider = { resolve: () => { throw new Error("offline"); } };
  const result = await new ResolveTool(f.store, { providers: [broken] }).call(
    { prompt: "<Contact_name1>", otherInfo: null }, f.context,
  );
  assert.equal(result.unresolved[0]?.reason, "PROVIDER_ERROR");
});

test("returns partial and leaves missing placeholders unchanged", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  f.seed("<Number1>", "5", Category.NUMBER);
  const result = await new ResolveTool(f.store).call({
    prompt: "<Number1> <Number2>", otherInfo: null,
  }, f.context);
  assert.equal(result.status, "PARTIAL");
  assert.equal(result.resolvedPrompt, "<Resolved1> <Number2>");
});

test("returns no-match for prompts without placeholders", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const result = await new ResolveTool(f.store).call({ prompt: "hello", otherInfo: null }, f.context);
  assert.equal(result.status, "NO_MATCH");
  assert.equal(result.resolvedPrompt, "hello");
});

test("reuses one resolution for a repeated token", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  f.seed("<Number1>", "5", Category.NUMBER);
  const result = await new ResolveTool(f.store).call({
    prompt: "<Number1> plus <Number1>", otherInfo: null,
  }, f.context);
  assert.equal(result.resolvedPrompt, "<Resolved1> plus <Resolved1>");
  assert.equal(result.resolutions.length, 1);
});

test("is idempotent across calls", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  f.seed("<Number1>", "5", Category.NUMBER);
  const tool = new ResolveTool(f.store);
  const first = await tool.call({ prompt: "<Number1>", otherInfo: null }, f.context);
  const second = await tool.call({ prompt: "<Number1>", otherInfo: null }, f.context);
  assert.equal(first.resolvedPrompt, second.resolvedPrompt);
});

test("isolates users, sessions, and sources", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  f.seed("<Number1>", "5", Category.NUMBER);
  const tool = new ResolveTool(f.store);
  for (const context of [
    { userId: "other", sessionId: "session-1", source: Source.USER },
    { userId: "user-1", sessionId: "other", source: Source.USER },
    { userId: "user-1", sessionId: "session-1", source: Source.EXTERNAL },
  ] satisfies ResolveContext[]) {
    const result = await tool.call({ prompt: "<Number1>", otherInfo: null }, context);
    assert.equal(result.status, "UNRESOLVED");
  }
});

test("rejects spoofed resolved placeholders", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const result = await new ResolveTool(f.store).call({
    prompt: "send <Resolved1>", otherInfo: null,
  }, f.context);
  assert.equal(result.errorCode, "RESOLVED_PLACEHOLDER_SPOOF");
  assert.equal(result.resolvedPrompt, null);
});

test("requires exact tool arguments", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const result = await new ResolveTool(f.store).call({ prompt: "hello" }, f.context);
  assert.equal(result.errorCode, "INVALID_RESOLVE_ARGUMENT");
});

test("marks otherInfo as untrusted hint data", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const result = await new ResolveTool(f.store).call({
    prompt: "hello", otherInfo: { asset: "ETH" },
  }, f.context);
  assert.deepEqual(result.warnings, ["OTHER_INFO_IS_UNTRUSTED_HINT_DATA"]);
});

test("trusted execution lookup returns values only in the same scope", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  f.seed("<Number1>", "5", Category.NUMBER);
  const tool = new ResolveTool(f.store);
  const result = await tool.call({ prompt: "<Number1>", otherInfo: null }, f.context);
  const name = result.resolutions[0]!.resolvedPlaceholder;
  assert.deepEqual(Object.fromEntries(await tool.lookupForExecution(new Set([name]), f.context)), {
    [name]: "5",
  });
  assert.equal((await tool.lookupForExecution(new Set([name]), {
    ...f.context, sessionId: "other",
  })).size, 0);
});
