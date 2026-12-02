// reference_calculator: references-only parsing, placeholders resolved by calling the
// reference gate from inside the calculator, and per-chat scoping of its results. Results are
// named <Placeholder_NumberN> from the vault's number counter (VaultRepository.reserveIndex),
// the same schema and counter as firewall placeholders, and stored in calculator_references.
//
// No network and no Python: the app database and the firewall vault are real SQLCipher
// files in a temp directory with a static test key. Placeholders are written through
// VaultRepository.resolveMappings(), the same path the input firewall uses.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";

import type { ChatScope, ReferenceGate } from "../../src/chat/agent-runtime.js";
import { createReferenceGate } from "../../src/chat/reference-gate.js";
import { loadConfig, setConfig } from "../../src/config/env.js";
import { createVaultContainer, type VaultContainer } from "../../src/container.js";
import { closeDatabase, initDatabase } from "../../src/db/index.js";
import { createLogger } from "../../src/logger/logger.js";
import { HOST_META_KEY, callHostScope } from "../../src/mcp/host_context.js";
import { tools } from "../../src/mcp/registry.js";
import {
  configureReferenceCalculatorRuntime,
  parseVaultNumber,
  referenceCalculator,
  resetReferenceCalculatorRuntimeForTests,
  saveNumberReference,
} from "../../src/mcp/mcp_tools/reference_calculator.js";
import { ToolError } from "../../src/mcp/utils/errors.js";
import { collectReferences, processReferenceExpression, type CalculationResult, type DatabaseClient } from "../../src/mcp/mcp_tools/calculator_relational.js";
import { StaticKeyProvider } from "../helpers.js";

const isCode = (code: string) => (e: unknown) => e instanceof ToolError && e.code === code;

// ─── Parser only (fake store, no database) ───────────────────────────────────

function fakeDb(values: Record<string, number>) {
  const fetched: string[] = [];
  const saved: number[] = [];
  const db: DatabaseClient = {
    fetch: async (ref) => {
      fetched.push(ref);
      if (!(ref in values)) throw new ToolError("REFERENCE_NOT_FOUND", `missing ${ref}`);
      return values[ref]!;
    },
    save: async (v) => {
      saved.push(v);
      return "<Placeholder_Number99>";
    },
  };
  return { db, fetched, saved };
}

// <Placeholder_Number4> stands for an earlier calculator result: same form as the others.
const VALUES = { "<Placeholder_Number1>": 10, "<Placeholder_Number2>": 5, "<Placeholder_Number12>": 3, "<Placeholder_Number4>": 30 };

async function evaluate(expr: string): Promise<number> {
  const f = fakeDb(VALUES);
  await processReferenceExpression(expr, f.db);
  return f.saved[0]!;
}

// Arithmetic results carry a reference; fails the test if a comparison result comes back instead.
function refOf(r: CalculationResult): string {
  assert.ok("reference" in r, `expected a reference, got ${JSON.stringify(r)}`);
  return r.reference;
}

describe("parser: placeholders vs relational operators", () => {
  const cases: Array<[string, number]> = [
    ["(<Placeholder_Number1> + <Placeholder_Number2>) * <Placeholder_Number1>", 150],
    // A comparison inside parentheses is 1 or 0 in arithmetic, and the result is saved.
    ["(<Placeholder_Number1> > <Placeholder_Number2>) * 5", 5],
    ["(<Placeholder_Number1> < <Placeholder_Number2>) + 7", 7],
    ["<Placeholder_Number12> * <Placeholder_Number1>", 30],
    ["<Placeholder_Number4> - <Placeholder_Number2>", 25],
    ["-<Placeholder_Number1> ^ <Placeholder_Number12>", -1000],
    // Raw numbers mix with references; the result is still saved as a placeholder.
    ["10 + 5", 15],
    ["<Placeholder_Number1> * 2", 20],
    ["<Placeholder_Number1> + 0.5", 10.5],
    ["<Placeholder_Number1> * .5", 5],
    ["2 * 10^18", 2e18],
    ["<Placeholder_Number1> * 1e-3", 0.01],
  ];
  for (const [expr, expected] of cases) {
    test(`${expr} = ${expected}`, async () => {
      assert.equal(await evaluate(expr), expected);
    });
  }

  test("collectReferences returns each reference once, in order", () => {
    assert.deepEqual(
      collectReferences("<Placeholder_Number2> + <Placeholder_Number1> * <Placeholder_Number2> - <Placeholder_Number4>"),
      ["<Placeholder_Number2>", "<Placeholder_Number1>", "<Placeholder_Number4>"],
    );
  });

  test("a result reference is returned as <Placeholder_NumberN>", async () => {
    const f = fakeDb(VALUES);
    const r = await processReferenceExpression("<Placeholder_Number1> + <Placeholder_Number2>", f.db);
    assert.equal(refOf(r), "<Placeholder_Number99>");
  });
});

describe("parser: an outermost comparison returns satisfied and saves nothing", () => {
  const cases: Array<[string, boolean]> = [
    ["<Placeholder_Number1> < <Placeholder_Number2>", false],
    ["<Placeholder_Number1><<Placeholder_Number2>", false],
    ["<Placeholder_Number1> <= <Placeholder_Number2>", false],
    ["<Placeholder_Number1> > <Placeholder_Number2>", true],
    ["<Placeholder_Number1>><Placeholder_Number2>", true],
    ["<Placeholder_Number1> >= <Placeholder_Number1>", true],
    ["<Placeholder_Number1> == <Placeholder_Number1>", true],
    ["<Placeholder_Number1> != <Placeholder_Number2>", true],
    // Balance-vs-threshold shape from CMP-RC-CALC-002: arithmetic on each side, comparison outermost.
    ["<Placeholder_Number1> * 10^18 / 10^18 > <Placeholder_Number2>", true],
    ["(<Placeholder_Number1> + <Placeholder_Number2>) * 2 >= 100", false],
  ];
  for (const [expr, expected] of cases) {
    test(`${expr} -> satisfied: ${expected}`, async () => {
      const f = fakeDb(VALUES);
      const r = await processReferenceExpression(expr, f.db);
      assert.deepEqual(r, { satisfied: expected, expression: expr });
      assert.deepEqual(f.saved, [], "nothing saved for a comparison");
    });
  }
});

describe("parser: rejected input never touches the store", () => {
  const rejected: Array<[string, string]> = [
    ["1e999 + 1", "out of range"],
    ["<Placeholder_Number0>", "malformed placeholder"],
    ["< Number1>", "malformed placeholder"],
    ["<number1>", "malformed placeholder"],
    ["<Placeholder_Number1 >", "malformed placeholder"],
    ["<Number1>", "malformed placeholder"], // old pre-rename form
    ["<placeholder_number1>", "malformed placeholder"],
    ["< Placeholder_Number1>", "malformed placeholder"],
    ["<Placeholder_Number1> + $", "unsupported character"],
    // Bare names, including the old calc_ result names, are not references.
    ["calc_51cf8ee3f4281260 + <Placeholder_Number1>", "is not a reference"],
    ["<Placeholder_Number1> * total", "is not a reference"],
    ["", "cannot be empty"],
  ];
  for (const [expr, issue] of rejected) {
    test(`rejects ${JSON.stringify(expr)} (${issue})`, async () => {
      const f = fakeDb(VALUES);
      await assert.rejects(processReferenceExpression(expr, f.db), (e: unknown) => {
        return isCode("INVALID_INPUT")(e) && (e as Error).message.includes(issue);
      });
      assert.deepEqual(f.fetched, [], "no lookup for a rejected expression");
      assert.deepEqual(f.saved, [], "nothing saved for a rejected expression");
    });
  }
});

describe("parseVaultNumber: 1000 and 1,000 are the same", () => {
  const ok: Array<[string, number]> = [
    ["1000", 1000],
    ["1,000", 1000],
    [" 1,000 ", 1000],
    ["1,234,567.5", 1234567.5],
    ["-1,000", -1000],
    ["0.25", 0.25],
    ["2.5e3", 2500],
  ];
  for (const [raw, n] of ok) test(`${JSON.stringify(raw)} -> ${n}`, () => assert.equal(parseVaultNumber(raw), n));

  for (const raw of ["1,00", "10,5", "1,0000", ",100", "1,", "1.000,5", "abc", "", "0x10", "5 ETH"]) {
    test(`${JSON.stringify(raw)} is rejected`, () => assert.equal(parseVaultNumber(raw), null));
  }
});

// ─── Real app database + real firewall vault, resolved through the reference gate ───────────

describe("reference_calculator resolving placeholders through the reference gate", () => {
  let dir: string;
  let vault: VaultContainer;
  let gate: ReferenceGate;
  let hostScope: ChatScope | undefined;

  const A = { userId: "u1", chatSessionId: "s1" };
  const B = { userId: "u2", chatSessionId: "s2" };
  // Runs the tool as the agent host would: with `scope` as this call's signed-in caller (host_context.ts).
  const runAny = (expression: string, scope?: ChatScope) => callHostScope(scope, () => referenceCalculator({ expression }));
  // Arithmetic calls: the result always carries a reference.
  const run = async (expression: string, scope?: ChatScope) => ({ reference: refOf(await runAny(expression, scope)) });

  const seed = (userId: string, sessionId: string, values: string[]) =>
    vault.vault.resolveMappings(
      values.map((normalizedValue) => ({ userId, sessionId, promptId: "p1", source: "USER" as const, category: "number" as const, normalizedValue })),
    );
  // Names are unique per chat only (the same <Placeholder_NumberN> exists in many chats), so look up by scope.
  const row = (name: string, scope: ChatScope = A) => {
    const found = vault.vault.findMappingsByName({ userId: scope.userId, sessionId: scope.chatSessionId, source: "USER" }, [name])[0];
    return found ? { value: Number(found.placeholder_value), user_id: found.user_id, session_id: found.session_id } : undefined;
  };

  before(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "calc-ref-")));
    const cfg = loadConfig({
      LOG_LEVEL: process.env["TEST_LOG_LEVEL"] ?? "fatal",
      APP_DB_PATH: path.join(dir, "app.db"),
      VAULT_DB_PATH: path.join(dir, "vault.db"),
      FIREWALL_AUTO_DOWNLOAD_MODEL: "false",
    });
    setConfig(cfg);
    const logger = createLogger(cfg.log, { service: "test", fd: 2 });
    vault = createVaultContainer(cfg, logger, { keyProvider: new StaticKeyProvider() });
    initDatabase({ config: cfg, logger, keyProvider: new StaticKeyProvider(), vault: vault.vault });
    // The same gate the web chat server builds (core/src/http/server.ts).
    gate = createReferenceGate({ vault: vault.vault });

    seed("u1", "s1", ["10", "5", "1,000"]); // <Placeholder_Number1..3> in chat A
    seed("u2", "s2", ["99"]); // <Placeholder_Number1> in chat B
  });

  // Production wiring (host_runtime.ts lazyCalculatorGate): the vault's USER number counter + placeholders table.
  const saveNumberPlaceholder = (scope: ChatScope, value: string) =>
    vault.vault.saveNumberPlaceholder({ userId: scope.userId, sessionId: scope.chatSessionId, source: "USER" }, value);
  const reserveNumberName = (scope: ChatScope) =>
    vault.vault.reserveIndex({ userId: scope.userId, sessionId: scope.chatSessionId, source: "USER" }, "number").placeholderName;
  const indexOf = (name: string) => Number(/^<Placeholder_Number(\d+)>$/.exec(name)?.[1]);

  beforeEach(() => {
    hostScope = undefined;
    configureReferenceCalculatorRuntime({ gate, saveNumberPlaceholder, getHostScope: () => hostScope });
  });

  after(() => {
    resetReferenceCalculatorRuntimeForTests();
    vault.close();
    closeDatabase();
    setConfig(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test("evaluates placeholders for the call's caller and saves the result in that chat", async () => {
    const r = await run("(<Placeholder_Number1> + <Placeholder_Number2>) * <Placeholder_Number1>", A);
    assert.match(r.reference, /^<Placeholder_Number[1-9]\d*>$/);
    assert.deepEqual({ ...row(r.reference) }, { value: 150, user_id: "u1", session_id: "s1" });
  });

  test("result names continue the chat's number counter and never collide with firewall placeholders", async () => {
    // Chat A was seeded with <Placeholder_Number1..3>: results come after them.
    const first = await run("<Placeholder_Number1> + <Placeholder_Number2>", A);
    assert.ok(indexOf(first.reference) > 3, `${first.reference} must not reuse a seeded index`);

    // A firewall placeholder allocated after the result takes the next index, not the result's.
    const [next] = vault.vault.resolveMappings([
      { userId: "u1", sessionId: "s1", promptId: "p-later", source: "USER", category: "number", normalizedValue: "7" },
    ]);
    assert.equal(indexOf(next!.placeholderName), indexOf(first.reference) + 1);

    // And the following result continues after that.
    const second = await run("<Placeholder_Number1> + <Placeholder_Number1>", A);
    assert.equal(indexOf(second.reference), indexOf(next!.placeholderName) + 1);
  });

  test("a result name is stored directly in the vault placeholders table with source USER and null wallet_address", async () => {
    const r = await run("<Placeholder_Number1> + <Placeholder_Number2>", A);
    const mappings = vault.vault.findMappingsByName({ userId: "u1", sessionId: "s1", source: "USER" }, [r.reference]);
    assert.equal(mappings.length, 1);
    assert.equal(mappings[0]!.placeholder_value, "15");
    assert.equal(mappings[0]!.wallet_address, null);
    assert.equal(mappings[0]!.source, "USER");
  });

  test("a result can be passed to another tool: the gate swaps in its value", async () => {
    const r = await run("<Placeholder_Number1> * <Placeholder_Number2>", A);
    const toolGate = createReferenceGate({ vault: vault.vault });
    const resolved = await toolGate.resolveArgs({ amount: r.reference, note: `send ${r.reference} USDC` }, A);
    assert.deepEqual(resolved, { ok: true, args: { amount: "50", note: "send 50 USDC" } });

    // Another chat cannot use it.
    const other = await toolGate.resolveArgs({ amount: r.reference }, B);
    assert.equal(other.ok, false);
  });

  test("a vault failure while saving the result is INTERNAL_ERROR and nothing is saved", async () => {
    const count = () => vault.vault.countRows().placeholders;
    const before = count();
    configureReferenceCalculatorRuntime({
      gate,
      saveNumberPlaceholder: () => {
        throw new Error("vault locked");
      },
    });
    await assert.rejects(run("<Placeholder_Number1> + <Placeholder_Number2>", A), (e: unknown) => {
      return isCode("INTERNAL_ERROR")(e) && (e as ToolError).cause instanceof Error;
    });
    assert.equal(count(), before);
  });

  test("the gate reads saved vault numbers without a resolution table", async () => {
    await run("<Placeholder_Number2> + <Placeholder_Number2>", A);
    const saved = vault.vault.findMappingsByName({ userId: 'u1', sessionId: 's1', source: 'USER' }, ['<Placeholder_Number2>']);
    assert.equal(saved[0]?.placeholder_value, '5');
  });

  test("a result can be used in a later call in the same chat", async () => {
    const a = await run("<Placeholder_Number1> * <Placeholder_Number2>", A);
    const b = await run(`${a.reference} - <Placeholder_Number2>`, A);
    assert.equal(row(b.reference)!.value, 45);
  });

  test("a vault value of 1,000 is read as 1000", async () => {
    const r = await run("<Placeholder_Number3> + <Placeholder_Number1>", A);
    assert.equal(row(r.reference)!.value, 1010);
  });

  test("the same placeholder name resolves per chat", async () => {
    const r = await run("<Placeholder_Number1> + <Placeholder_Number1>", B);
    assert.equal(row(r.reference, B)!.value, 198);
  });

  test("placeholders from another chat are not found", async () => {
    // Chat B only knows its seeded <Placeholder_Number1> and results it saved itself; A's 1,000 is not visible.
    const name = "<Placeholder_Number40>";
    assert.equal(row(name, B), undefined);
    await assert.rejects(run(`${name} + <Placeholder_Number1>`, B), isCode("REFERENCE_NOT_FOUND"));
  });

  test("two chats can hold the same result name with different values", async () => {
    const a = await run("<Placeholder_Number1> + <Placeholder_Number2>", A); // 15 in chat A
    // Advance chat B's counter to A's index, then save a result in B under the same name.
    while (indexOf(reserveNumberName(B)) < indexOf(a.reference) - 1) {
      /* gaps are harmless */
    }
    const b = await run("<Placeholder_Number1> + <Placeholder_Number1>", B); // 198 in chat B
    assert.equal(b.reference, a.reference, "same name in both chats");
    assert.equal(row(a.reference, A)!.value, 15);
    assert.equal(row(b.reference, B)!.value, 198);
  });

  test("results from another chat are not found", async () => {
    const mine = await run("<Placeholder_Number1> + <Placeholder_Number2>", A);
    // Precondition: B has no value of its own under the same name.
    assert.equal(row(mine.reference, B), undefined);
    await assert.rejects(run(`${mine.reference} + <Placeholder_Number1>`, B), isCode("REFERENCE_NOT_FOUND"));
  });

  test("without a chat scope the MCP_HOST_* identity is used (Inspector, mcp:check)", async () => {
    hostScope = A;
    const r = await run("<Placeholder_Number1> - <Placeholder_Number2>");
    assert.deepEqual({ ...row(r.reference) }, { value: 5, user_id: "u1", session_id: "s1" });
  });

  test("the caller from _meta wins over the MCP_HOST_* identity", async () => {
    hostScope = A;
    const r = await run("<Placeholder_Number1> + <Placeholder_Number1>", B);
    assert.deepEqual({ ...row(r.reference, B) }, { value: 198, user_id: "u2", session_id: "s2" });
    assert.equal(row(r.reference, A)?.value === 198, false, "not saved in the MCP_HOST_* chat");
  });

  test("with neither a chat scope nor a host identity the calculator fails closed", async () => {
    await assert.rejects(run("<Placeholder_Number1> + <Placeholder_Number2>"), isCode("INTERNAL_ERROR"));
  });

  test("a comparison returns satisfied in plain view, saves nothing and records no origin", async () => {
    const recorded: unknown[] = [];
    configureReferenceCalculatorRuntime({ gate, saveNumberPlaceholder, recordOrigin: (_s, o) => recorded.push(o) });
    const count = () => vault.vault.countRows().placeholders;
    const before = count();
    // Chat A: <Placeholder_Number1> = 10, <Placeholder_Number2> = 5.
    assert.deepEqual(await runAny("<Placeholder_Number1> > <Placeholder_Number2>", A), { satisfied: true, expression: "<Placeholder_Number1> > <Placeholder_Number2>" });
    assert.deepEqual(await runAny("<Placeholder_Number1> / 2 < <Placeholder_Number2>", A), { satisfied: false, expression: "<Placeholder_Number1> / 2 < <Placeholder_Number2>" });
    assert.equal(count(), before, "no placeholder saved");
    assert.deepEqual(recorded, [], "no origin recorded");
    // A comparison inside arithmetic still gives a reference: (10 > 5) * 5 = 5.
    const r = await run("(<Placeholder_Number1> > <Placeholder_Number2>) * 5", A);
    assert.equal(row(r.reference, A)!.value, 5);
    assert.equal(recorded.length, 1);
  });

  test("through defineTool: a comparison's JSON has satisfied and no reference", async () => {
    const tool = tools.find((t) => t.name === "reference_calculator")!;
    const res = await tool.run({ expression: "<Placeholder_Number1> >= <Placeholder_Number2>" }, { _meta: { [HOST_META_KEY]: B } });
    assert.equal(res.isError, undefined);
    const body = JSON.parse((res.content[0] as { text: string }).text);
    assert.equal(body.satisfied, true);
    assert.equal("reference" in body, false);
  });

  test("raw numbers are accepted and the result is saved as a placeholder", async () => {
    const r = await run("<Placeholder_Number1> * 2", A);
    assert.match(r.reference, /^<Placeholder_Number[1-9][0-9]*>$/);
    assert.equal(row(r.reference, A)!.value, 20);
  });

  test("invalid expressions are rejected before any lookup and nothing is saved", async () => {
    const count = () => vault.vault.countRows().placeholders;
    const before = count();
    await assert.rejects(run("<Placeholder_Number1> * total", A), isCode("INVALID_INPUT"));
    assert.equal(count(), before);
  });

  test("a gate system failure is REFERENCE_LOOKUP_FAILED, not a missing reference", async () => {
    configureReferenceCalculatorRuntime({ gate: { resolveArgs: async () => { throw new Error("vault locked"); } }, saveNumberPlaceholder });
    await assert.rejects(run("<Placeholder_Number1> + <Placeholder_Number2>", A), isCode("REFERENCE_LOOKUP_FAILED"));
    configureReferenceCalculatorRuntime({
      gate: { resolveArgs: async () => ({ ok: false as const, code: "RESOLVE_FAILED", message: "x" }) },
      saveNumberPlaceholder,
    });
    await assert.rejects(run("<Placeholder_Number1> + <Placeholder_Number2>", A), isCode("REFERENCE_LOOKUP_FAILED"));
  });

  test("a gate that leaves the placeholder unresolved is never treated as a value", async () => {
    configureReferenceCalculatorRuntime({ gate: { resolveArgs: async (args) => ({ ok: true as const, args }) }, saveNumberPlaceholder });
    await assert.rejects(run("<Placeholder_Number1> + <Placeholder_Number2>", A), isCode("REFERENCE_LOOKUP_FAILED"));
  });

  test("saveNumberReference (read_chain balances) stores a number placeholder for the caller's chat", async () => {
    const ref = (await callHostScope(A, async () => saveNumberReference(1500)))!;
    assert.match(ref, /^<Placeholder_Number\d+>$/);
    assert.deepEqual({ ...row(ref, A) }, { value: 1500, user_id: "u1", session_id: "s1" });
    // The calculator can use it like any of its own results.
    const sum = await run(`${ref} + 1`, A);
    assert.equal(row(sum.reference, A)!.value, 1501);
    // No chat scope: nothing is saved and the caller keeps the raw value.
    assert.equal(saveNumberReference(1500), undefined);
    resetReferenceCalculatorRuntimeForTests();
    assert.equal(await callHostScope(A, async () => saveNumberReference(1500)), undefined);
  });

  test("without a configured runtime the calculator fails closed", async () => {
    resetReferenceCalculatorRuntimeForTests();
    await assert.rejects(run("<Placeholder_Number1> + <Placeholder_Number2>", A), isCode("INTERNAL_ERROR"));
  });

  test("through defineTool: the caller is read from the request's _meta (wallet-agent/host)", async () => {
    const tool = tools.find((t) => t.name === "reference_calculator")!;
    const expression = "<Placeholder_Number1> + <Placeholder_Number1>";

    const ok = await tool.run({ expression }, { _meta: { [HOST_META_KEY]: B } });
    assert.equal(ok.isError, undefined);
    const ref = JSON.parse((ok.content[0] as { text: string }).text).reference as string;
    assert.deepEqual({ ...row(ref, B) }, { value: 198, user_id: "u2", session_id: "s2" });

    // Malformed host meta is rejected; foreign _meta is no identity (fails closed): never half-trusted.
    for (const _meta of [{ [HOST_META_KEY]: { userId: "" } }, { [HOST_META_KEY]: "u2" }, { other: B }]) {
      const bad = await tool.run({ expression }, { _meta });
      assert.equal(bad.isError, true);
      assert.equal((bad.structuredContent as { error: { code: string } }).error.code, "INTERNAL_ERROR");
    }
  });
});

