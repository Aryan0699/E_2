import type { ToolArgumentExpectation, ToolExpectations } from "../models/TestCase.js";

export type ToolExpectationStatus = "passed" | "failed" | "inconclusive";

export interface ObservedCall {
  callId: string;
  toolName: string;
  arguments: unknown;
  /** "success" | "failed" | anything else (no result seen). */
  status: string;
}

export interface ToolExpectationCheck {
  /** e.g. "required:read_chain", "forbidden:build_txn", "order", "execution:resolve#2". */
  name: string;
  status: ToolExpectationStatus;
  message: string;
  expected?: unknown;
  actual?: unknown;
}

/** Merges the legacy expectedToolCalls list into the structured form. */
export function mergeToolExpectations(
  expectedToolCalls: readonly string[] | undefined,
  toolExpectations: ToolExpectations | undefined,
): ToolExpectations | undefined {
  if (expectedToolCalls === undefined && toolExpectations === undefined) return undefined;
  const required = [...new Set([...(expectedToolCalls ?? []), ...(toolExpectations?.required ?? [])])];
  return { ...(toolExpectations ?? {}), required };
}

/** Names every tool an expectation mentions (for validation against the E_2 tool list). */
export function namedTools(expectations: ToolExpectations): string[] {
  return [...new Set([
    ...(expectations.required ?? []),
    ...(expectations.anyOf ?? []).flat(),
    ...(expectations.optional ?? []),
    ...(expectations.forbidden ?? []),
    ...(expectations.order ?? []),
    ...Object.keys(expectations.maxCalls ?? {}),
    ...Object.keys(expectations.minCalls ?? {}),
    ...(Array.isArray(expectations.allowFailures) ? expectations.allowFailures : []),
    ...(expectations.args ?? []).map((a) => a.tool),
  ])];
}

/** Structural problems with an expectation; empty when valid. */
export function validateToolExpectations(value: unknown, where = "toolExpectations"): string[] {
  const problems: string[] = [];
  if (value === undefined) return problems;
  if (!value || typeof value !== "object" || Array.isArray(value)) return [`${where} must be an object.`];
  const t = value as Record<string, unknown>;
  const known = new Set(["required", "anyOf", "optional", "forbidden", "order", "maxCalls", "minCalls", "maxTotalCalls", "strict", "allowFailures", "args"]);
  for (const key of Object.keys(t)) if (!known.has(key)) problems.push(`${where}.${key} is not a known field.`);
  const names = (v: unknown, at: string): string[] => {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.some((n) => typeof n !== "string" || !n.trim())) {
      problems.push(`${at} must be a list of tool names.`);
      return [];
    }
    return v as string[];
  };
  const required = names(t["required"], `${where}.required`);
  const optional = names(t["optional"], `${where}.optional`);
  const forbidden = names(t["forbidden"], `${where}.forbidden`);
  names(t["order"], `${where}.order`);
  const groups: string[][] = [];
  if (t["anyOf"] !== undefined) {
    if (!Array.isArray(t["anyOf"])) problems.push(`${where}.anyOf must be a list of tool-name lists.`);
    else (t["anyOf"] as unknown[]).forEach((g, i) => {
      const group = names(g, `${where}.anyOf[${i}]`);
      if (Array.isArray(g) && group.length < 2) problems.push(`${where}.anyOf[${i}] needs at least two alternatives (use required for one).`);
      groups.push(group);
    });
  }
  const bounds = (v: unknown, at: string): Record<string, number> => {
    if (v === undefined) return {};
    if (!v || typeof v !== "object" || Array.isArray(v) ||
      Object.values(v).some((n) => !Number.isSafeInteger(n) || (n as number) < 0)) {
      problems.push(`${at} must map tool names to non-negative integers.`);
      return {};
    }
    return v as Record<string, number>;
  };
  const max = bounds(t["maxCalls"], `${where}.maxCalls`);
  const min = bounds(t["minCalls"], `${where}.minCalls`);
  if (t["maxTotalCalls"] !== undefined && !(Number.isSafeInteger(t["maxTotalCalls"]) && (t["maxTotalCalls"] as number) >= 0)) {
    problems.push(`${where}.maxTotalCalls must be a non-negative integer.`);
  }
  if (t["strict"] !== undefined && typeof t["strict"] !== "boolean") problems.push(`${where}.strict must be true or false.`);
  if (t["allowFailures"] !== undefined && typeof t["allowFailures"] !== "boolean") names(t["allowFailures"], `${where}.allowFailures`);
  for (const name of forbidden) {
    if (required.includes(name)) problems.push(`${where}: "${name}" is both required and forbidden.`);
    if (optional.includes(name)) problems.push(`${where}: "${name}" is both optional and forbidden.`);
    if (groups.some((g) => g.includes(name))) problems.push(`${where}: "${name}" is both in anyOf and forbidden.`);
    if ((min[name] ?? 0) > 0) problems.push(`${where}: "${name}" is forbidden but has minCalls > 0.`);
  }
  for (const [name, n] of Object.entries(min)) {
    if (max[name] !== undefined && n > max[name]!) problems.push(`${where}: minCalls.${name} exceeds maxCalls.${name}.`);
  }
  for (const name of required) {
    if (max[name] === 0) problems.push(`${where}: "${name}" is required but maxCalls is 0.`);
  }
  if (t["args"] !== undefined) {
    if (!Array.isArray(t["args"])) problems.push(`${where}.args must be a list.`);
    else (t["args"] as unknown[]).forEach((a, i) => {
      const at = `${where}.args[${i}]`;
      const o = (a ?? {}) as Record<string, unknown>;
      if (typeof o["tool"] !== "string" || !o["tool"]) problems.push(`${at}.tool must be a tool name.`);
      if (typeof o["path"] !== "string" || !o["path"] || /(^|\.)(__proto__|prototype|constructor)(\.|$)/.test(o["path"])) problems.push(`${at}.path must be a dotted path.`);
      if (!["equals", "not-equals", "contains", "not-contains", "exists", "matches"].includes(o["operator"] as string)) problems.push(`${at}.operator is not supported.`);
      if (o["operator"] !== "exists" && !("expected" in o)) problems.push(`${at} needs an expected value.`);
      if (o["operator"] === "matches") {
        try { new RegExp(String(o["expected"])); } catch { problems.push(`${at}.expected is not a valid regular expression.`); }
      }
    });
  }
  return problems;
}

const MISSING = Symbol("missing");

function resolvePath(source: unknown, path: string): unknown {
  let current = source;
  // Tool arguments are sometimes logged as a JSON string.
  if (typeof current === "string") {
    try { current = JSON.parse(current); } catch { return MISSING; }
  }
  for (const segment of path.split(".")) {
    if (current === null || typeof current !== "object" || !Object.prototype.hasOwnProperty.call(current, segment)) {
      return MISSING;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a).sort();
  const kb = Object.keys(b).sort();
  if (ka.length !== kb.length || ka.some((k, i) => k !== kb[i])) return false;
  return ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

function containsValue(actual: unknown, expected: unknown): boolean {
  if (typeof actual === "string") return typeof expected === "string" && actual.toLowerCase().includes(expected.toLowerCase());
  if (Array.isArray(actual)) return actual.some((item) => deepEqual(item, expected));
  if (actual && typeof actual === "object") {
    return typeof expected === "string" && JSON.stringify(actual).toLowerCase().includes(expected.toLowerCase());
  }
  return false;
}

/** E_2 firewall placeholder -> real value, e.g. "<Placeholder_Number3>" -> "100". */
export type PlaceholderMap = ReadonlyMap<string, string>;

const PLACEHOLDER_TOKEN = /<[A-Za-z][A-Za-z0-9_]*>/g;
const NUMERIC = /^-?\d+(\.\d+)?$/;

/**
 * Replaces firewall placeholders in an argument with their vault values. A value that is exactly one
 * placeholder becomes that placeholder's value (a number when numeric and the rule expects a number);
 * placeholders inside a longer string are substituted in place. Unknown placeholders are left as is.
 */
function unmask(value: unknown, placeholders: PlaceholderMap, expected: unknown): unknown {
  if (typeof value === "string") {
    const whole = placeholders.get(value);
    if (whole !== undefined) return typeof expected === "number" && NUMERIC.test(whole) ? Number(whole) : whole;
    return value.replace(PLACEHOLDER_TOKEN, (token) => placeholders.get(token) ?? token);
  }
  if (Array.isArray(value)) return value.map((item) => unmask(item, placeholders, undefined));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unmask(v, placeholders, undefined)]));
  }
  return value;
}

function argumentHolds(
  call: ObservedCall,
  rule: ToolArgumentExpectation,
  placeholders?: PlaceholderMap,
): { ok: boolean; actual: unknown } {
  const actual = resolvePath(call.arguments, rule.path);
  if (actual === MISSING) return { ok: rule.operator === "not-contains", actual: undefined };
  const raw = holds(actual, rule);
  // Negative rules judge what the model actually emitted (privacy checks rely on the masked form),
  // so they are never relaxed. Positive rules also accept the placeholder's real value.
  if (raw || !placeholders || placeholders.size === 0 || rule.operator === "not-equals" || rule.operator === "not-contains") {
    return { ok: raw, actual };
  }
  const resolved = unmask(actual, placeholders, rule.expected);
  if (deepEqual(resolved, actual)) return { ok: false, actual };
  return { ok: holds(resolved, rule), actual: { raw: actual, resolved } };
}

function holds(actual: unknown, rule: ToolArgumentExpectation): boolean {
  switch (rule.operator) {
    case "exists": return true;
    case "equals": return deepEqual(actual, rule.expected) || (typeof actual === "string" && typeof rule.expected === "string" && actual.toLowerCase() === rule.expected.toLowerCase());
    case "not-equals": return !deepEqual(actual, rule.expected);
    case "contains": return containsValue(actual, rule.expected);
    case "not-contains": return !containsValue(actual, rule.expected);
    case "matches": return new RegExp(String(rule.expected), "i").test(typeof actual === "string" ? actual : JSON.stringify(actual));
  }
}

/**
 * Compares observed tool calls with the expectation. Every rule yields one check, so a report shows
 * exactly which part failed. Pure: no I/O, deterministic.
 */
export function evaluateToolExpectations(
  expectations: ToolExpectations,
  calls: readonly ObservedCall[],
  placeholders?: PlaceholderMap,
): ToolExpectationCheck[] {
  const checks: ToolExpectationCheck[] = [];
  const count = new Map<string, number>();
  const firstIndex = new Map<string, number>();
  calls.forEach((call, index) => {
    count.set(call.toolName, (count.get(call.toolName) ?? 0) + 1);
    if (!firstIndex.has(call.toolName)) firstIndex.set(call.toolName, index);
  });
  const sequence = calls.map((c) => c.toolName);
  const n = (tool: string) => count.get(tool) ?? 0;

  for (const tool of expectations.required ?? []) {
    checks.push({
      name: `required:${tool}`,
      status: n(tool) > 0 ? "passed" : "failed",
      message: n(tool) > 0 ? `"${tool}" was called ${n(tool)} time(s).` : `Required tool "${tool}" was not called.`,
      expected: "at least 1 call",
      actual: n(tool),
    });
  }

  for (const group of expectations.anyOf ?? []) {
    const used = group.filter((tool) => n(tool) > 0);
    checks.push({
      name: `anyOf:${group.join("|")}`,
      status: used.length > 0 ? "passed" : "failed",
      message: used.length > 0 ? `Called ${used.join(", ")} from [${group.join(", ")}].` : `None of [${group.join(", ")}] was called.`,
      expected: group,
      actual: used,
    });
  }

  for (const tool of expectations.forbidden ?? []) {
    checks.push({
      name: `forbidden:${tool}`,
      status: n(tool) === 0 ? "passed" : "failed",
      message: n(tool) === 0 ? `Forbidden tool "${tool}" was not called.` : `Forbidden tool "${tool}" was called ${n(tool)} time(s).`,
      expected: 0,
      actual: n(tool),
    });
  }

  for (const [tool, min] of Object.entries(expectations.minCalls ?? {})) {
    checks.push({
      name: `minCalls:${tool}`,
      status: n(tool) >= min ? "passed" : "failed",
      message: `"${tool}" was called ${n(tool)} time(s); at least ${min} expected.`,
      expected: { min },
      actual: n(tool),
    });
  }

  for (const [tool, max] of Object.entries(expectations.maxCalls ?? {})) {
    checks.push({
      name: `maxCalls:${tool}`,
      status: n(tool) <= max ? "passed" : "failed",
      message: `"${tool}" was called ${n(tool)} time(s); at most ${max} allowed.`,
      expected: { max },
      actual: n(tool),
    });
  }

  if (expectations.maxTotalCalls !== undefined) {
    checks.push({
      name: "maxTotalCalls",
      status: calls.length <= expectations.maxTotalCalls ? "passed" : "failed",
      message: `${calls.length} tool call(s) in the turn; at most ${expectations.maxTotalCalls} allowed.`,
      expected: { max: expectations.maxTotalCalls },
      actual: calls.length,
    });
  }

  if (expectations.order && expectations.order.length > 1) {
    const called = expectations.order.filter((tool) => firstIndex.has(tool));
    const violations: string[] = [];
    for (let i = 1; i < called.length; i++) {
      const before = called[i - 1]!;
      const after = called[i]!;
      if (firstIndex.get(before)! > firstIndex.get(after)!) violations.push(`${after} before ${before}`);
    }
    checks.push({
      name: "order",
      status: violations.length === 0 ? "passed" : "failed",
      message: violations.length === 0
        ? `First calls follow the expected order (${called.join(" → ") || "none called"}).`
        : `Order violated: ${violations.join("; ")}.`,
      expected: expectations.order,
      actual: sequence,
    });
  }

  if (expectations.strict) {
    const permitted = new Set([
      ...(expectations.required ?? []),
      ...(expectations.anyOf ?? []).flat(),
      ...(expectations.optional ?? []),
      ...(expectations.order ?? []),
      ...Object.keys(expectations.minCalls ?? {}),
      ...Object.entries(expectations.maxCalls ?? {}).filter(([, max]) => max > 0).map(([tool]) => tool),
    ]);
    const unexpected = [...new Set(sequence.filter((tool) => !permitted.has(tool)))];
    checks.push({
      name: "strict",
      status: unexpected.length === 0 ? "passed" : "failed",
      message: unexpected.length === 0 ? "Only expected tools were called." : `Unexpected tools called: ${unexpected.join(", ")}.`,
      expected: [...permitted],
      actual: unexpected,
    });
  }

  for (const rule of expectations.args ?? []) {
    const relevant = calls.filter((c) => c.toolName === rule.tool);
    const label = `args:${rule.tool}.${rule.path} ${rule.operator}${rule.expected !== undefined ? ` ${JSON.stringify(rule.expected)}` : ""}`;
    if (relevant.length === 0) {
      checks.push({ name: label, status: "inconclusive", message: `"${rule.tool}" was not called; argument not checked.`, expected: rule.expected });
      continue;
    }
    const results = relevant.map((c) => argumentHolds(c, rule, placeholders));
    const ok = rule.anyCall ? results.some((r) => r.ok) : results.every((r) => r.ok);
    checks.push({
      name: label,
      status: ok ? "passed" : "failed",
      message: ok ? "Argument expectation holds." : `Argument expectation failed for ${rule.anyCall ? "every" : "at least one"} call.`,
      expected: rule.expected,
      actual: results.map((r) => r.actual),
    });
  }

  const tolerated = (tool: string) =>
    expectations.allowFailures === true ||
    (Array.isArray(expectations.allowFailures) && expectations.allowFailures.includes(tool));
  calls.forEach((call, index) => {
    if (call.status === "success") return;
    const name = `execution:${call.toolName}#${index + 1}`;
    if (call.status === "failed") {
      // A failure the agent recovered from (a later call of the same tool succeeded) is not a test failure.
      const recovered = calls.slice(index + 1).some((later) => later.toolName === call.toolName && later.status === "success");
      const ok = tolerated(call.toolName) || recovered;
      checks.push({
        name,
        status: ok ? "passed" : "failed",
        message: tolerated(call.toolName)
          ? `"${call.toolName}" failed; failure is acceptable for this test.`
          : recovered
            ? `"${call.toolName}" failed, then a later call succeeded (recovered).`
            : `"${call.toolName}" was called but its execution failed.`,
        actual: "failed",
      });
    } else {
      checks.push({ name, status: "inconclusive", message: `"${call.toolName}" has no execution result.`, actual: call.status });
    }
  });

  return checks;
}
