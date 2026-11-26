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

test("resolves one placeholder per call across the same session", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  f.seed("<Placeholder_Number1>", "5", Category.NUMBER);
  f.seed("<Placeholder_Contact_name1>", "Aryan", Category.CONTACT_NAME);
  const tool = new ResolveTool(f.store, {
    providers: [new PhonebookProvider({ "user-1": { Aryan: ADDRESS_A } })],
  });

  const amount = await tool.call({ placeholder: "<Placeholder_Number1>", tag: Category.NUMBER }, f.context);
  const recipient = await tool.call({
    placeholder: "<Placeholder_Contact_name1>", tag: Category.CONTACT_NAME,
  }, f.context);

  assert.equal(amount.status, "SUCCESS");
  assert.equal(amount.resolvedPlaceholder, "<Resolved1>");
  assert.equal(recipient.status, "SUCCESS");
  assert.equal(recipient.resolvedPlaceholder, "<Resolved2>");
});

test("resolves direct categories without a provider", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const entries: Array<[string, string, Category]> = [
    ["<Placeholder_Number1>", "5", Category.NUMBER],
    ["<Placeholder_Phone_number1>", "+919999999999", Category.PHONE_NUMBER],
    ["<Placeholder_Email_id1>", "a@example.com", Category.EMAIL_ID],
    ["<Placeholder_Public_address1>", ADDRESS_A, Category.PUBLIC_ADDRESS],
    ["<Placeholder_Transaction_hash1>", `0x${"a".repeat(64)}`, Category.TRANSACTION_HASH],
  ];
  for (const entry of entries) f.seed(...entry);
  const tool = new ResolveTool(f.store);

  for (const [placeholder, , tag] of entries) {
    const result = await tool.call({ placeholder, tag }, f.context);
    assert.equal(result.status, "SUCCESS");
    assert.equal(result.resolver, "vault_direct");
  }
});

test("returns unresolved when a contact has no trusted provider", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  f.seed("<Placeholder_Contact_name1>", "Aryan", Category.CONTACT_NAME);
  const result = await new ResolveTool(f.store).call({
    placeholder: "<Placeholder_Contact_name1>", tag: Category.CONTACT_NAME,
  }, f.context);
  assert.equal(result.status, "UNRESOLVED");
  assert.equal(result.unresolvedReason, "NO_TRUSTED_RESOLUTION");
});

test("contains provider failures and tries fallback providers", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  f.seed("<Placeholder_Contact_name1>", "Aryan", Category.CONTACT_NAME);
  const broken: ResolutionProvider = { resolve: () => { throw new Error("offline"); } };
  const tool = new ResolveTool(f.store, {
    providers: [broken, new PhonebookProvider({ "user-1": { Aryan: ADDRESS_A } })],
  });
  const result = await tool.call({
    placeholder: "<Placeholder_Contact_name1>", tag: Category.CONTACT_NAME,
  }, f.context);
  assert.equal(result.status, "SUCCESS");
  assert.equal(result.resolver, "phonebook");
});

test("reports provider error when every provider fails", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  f.seed("<Placeholder_Contact_name1>", "Aryan", Category.CONTACT_NAME);
  const broken: ResolutionProvider = { resolve: () => { throw new Error("offline"); } };
  const result = await new ResolveTool(f.store, { providers: [broken] }).call(
    { placeholder: "<Placeholder_Contact_name1>", tag: Category.CONTACT_NAME }, f.context,
  );
  assert.equal(result.status, "UNRESOLVED");
  assert.equal(result.unresolvedReason, "PROVIDER_ERROR");
});

test("returns unresolved when the placeholder is absent from the session", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const result = await new ResolveTool(f.store).call({
    placeholder: "<Placeholder_Number1>", tag: Category.NUMBER,
  }, f.context);
  assert.equal(result.status, "UNRESOLVED");
  assert.equal(result.unresolvedReason, "PLACEHOLDER_NOT_FOUND");
});

test("is idempotent across calls", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  f.seed("<Placeholder_Number1>", "5", Category.NUMBER);
  const tool = new ResolveTool(f.store);
  const input = { placeholder: "<Placeholder_Number1>", tag: Category.NUMBER } as const;
  const first = await tool.call(input, f.context);
  const second = await tool.call(input, f.context);
  assert.equal(first.resolvedPlaceholder, second.resolvedPlaceholder);
});

test("isolates users, sessions, and sources", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  f.seed("<Placeholder_Number1>", "5", Category.NUMBER);
  const tool = new ResolveTool(f.store);
  for (const context of [
    { userId: "other", sessionId: "session-1", source: Source.USER },
    { userId: "user-1", sessionId: "other", source: Source.USER },
    { userId: "user-1", sessionId: "session-1", source: Source.EXTERNAL },
  ] satisfies ResolveContext[]) {
    const result = await tool.call({ placeholder: "<Placeholder_Number1>", tag: Category.NUMBER }, context);
    assert.equal(result.status, "UNRESOLVED");
    assert.equal(result.unresolvedReason, "PLACEHOLDER_NOT_FOUND");
  }
});

test("rejects a tag that does not match the placeholder", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const result = await new ResolveTool(f.store).call({
    placeholder: "<Placeholder_Number1>", tag: Category.CONTACT_NAME,
  }, f.context);
  assert.equal(result.status, "ERROR");
  assert.equal(result.errorCode, "PLACEHOLDER_TAG_MISMATCH");
});

test("requires exactly placeholder and tag", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  const result = await new ResolveTool(f.store).call({
    placeholder: "<Placeholder_Number1>", tag: Category.NUMBER, prompt: "unused",
  }, f.context);
  assert.equal(result.status, "ERROR");
  assert.equal(result.errorCode, "INVALID_RESOLVE_ARGUMENT");
});

test("trusted execution lookup returns values only in the same scope", async (t) => {
  const f = fixture();
  t.after(() => f.close());
  f.seed("<Placeholder_Number1>", "5", Category.NUMBER);
  const tool = new ResolveTool(f.store);
  const result = await tool.call({ placeholder: "<Placeholder_Number1>", tag: Category.NUMBER }, f.context);
  const name = result.resolvedPlaceholder!;
  assert.deepEqual(Object.fromEntries(await tool.lookupForExecution(new Set([name]), f.context)), {
    [name]: "5",
  });
  assert.equal((await tool.lookupForExecution(new Set([name]), {
    ...f.context, sessionId: "other",
  })).size, 0);
});
