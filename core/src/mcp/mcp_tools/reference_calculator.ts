import { z } from "zod";
import { randomBytes } from "node:crypto";
import {
  isFirewallPlaceholder,
  processReferenceExpression,
  type DatabaseClient,
} from "../../tools/calculator_relational.js";
import { execute, queryOne } from "../../db/index.js";
import type { ChatScope, ReferenceGate } from "../../chat/agent-runtime.js";
import { ToolError, throwIfAborted } from "../utils/errors.js";
import type { ToolContext } from "../define_tool.js";
import { currentCallHost } from "../host_context.js";

export const ReferenceCalculatorSchema = z.object({
  expression: z
    .string()
    .describe(
      "Expression over references only, e.g. (<Placeholder_Number1> + <Placeholder_Number2>) * calc_ab12 or <Placeholder_Number1> >= <Placeholder_Number2>. " +
        "Raw numbers are not allowed."
    ),
});

/**
 * Trusted wiring, set by the host at startup (never from tool arguments).
 *
 * Placeholders are resolved by calling the reference gate (core/src/chat/reference-gate.ts)
 * from inside the calculator: the same function the agent wrapper uses for every other tool,
 * so lookup rules, scoping and the tool_resolutions audit rows are identical.
 */
export interface ReferenceCalculatorRuntime {
  readonly gate: Pick<ReferenceGate, "resolveArgs">;
  /**
   * Identity for calls that carry no chat scope in `_meta` (MCP Inspector, CLI, mcp:check):
   * MCP_HOST_USER_ID / MCP_HOST_SESSION_ID. Undefined when not set.
   */
  getHostScope?(): ChatScope | undefined;
}

let runtime: ReferenceCalculatorRuntime | undefined;

export function configureReferenceCalculatorRuntime(configured: ReferenceCalculatorRuntime): void {
  runtime = configured;
}

/** Test-only reset for isolation between node:test cases. */
export function resetReferenceCalculatorRuntimeForTests(): void {
  runtime = undefined;
}

// A firewall "number" value must be a plain decimal, optionally with correct thousands
// separators ("1,000" == "1000", "1,234,567.5"). Ambiguous or malformed grouping ("1,00",
// "10,5", "1,0000") is bad data, never a guess.
const NUMERIC = /^-?(?:[0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/;

/** Parses a vault number value; null when it is not an unambiguous plain number. */
export function parseVaultNumber(raw: string): number | null {
  const value = raw.trim();
  if (!NUMERIC.test(value)) return null;
  const n = Number(value.replaceAll(",", ""));
  return Number.isFinite(n) ? n : null;
}

const notFound = (ref: string, hint: string) =>
  new ToolError("REFERENCE_NOT_FOUND", `Reference "${ref}" is not registered.`, {
    details: [{ field: "expression", issue: `unknown reference "${ref}"` }],
    hint,
  });

// Gate failures that mean "this chat has no such number" (vs. a system problem).
const NOT_FOUND_CODES = new Set(["REFERENCE_NOT_RESOLVED", "REFERENCE_NOT_FOUND"]);

// <Placeholder_NumberN> → reference gate → the real value for THIS chat.
async function fetchPlaceholder(current: ReferenceCalculatorRuntime, scope: ChatScope, ref: string): Promise<number> {
  let result: Awaited<ReturnType<ReferenceGate["resolveArgs"]>>;
  try {
    result = await current.gate.resolveArgs({ value: ref }, scope);
  } catch (cause) {
    throw new ToolError("REFERENCE_LOOKUP_FAILED", `Could not look up reference "${ref}".`, { cause });
  }
  if (!result.ok) {
    if (NOT_FOUND_CODES.has(result.code)) {
      throw notFound(ref, "This placeholder does not exist in the current chat. Use only placeholders from the user's message. Do not guess.");
    }
    throw new ToolError("REFERENCE_LOOKUP_FAILED", `Could not look up reference "${ref}".`, {
      cause: new Error(`gate: ${result.code}: ${result.message}`),
    });
  }
  const resolved = result.args?.["value"];
  // The gate leaves text it does not recognise unchanged: that is a wiring bug, not a value.
  if (typeof resolved !== "string" || resolved === ref) {
    throw new ToolError("REFERENCE_LOOKUP_FAILED", `Could not look up reference "${ref}".`, {
      cause: new Error("gate returned no value for the placeholder"),
    });
  }
  const value = parseVaultNumber(resolved);
  if (value === null) {
    throw new ToolError("REFERENCE_DATA_INVALID", `Reference "${ref}" does not hold a plain number.`, {
      cause: new Error("resolved value is not a plain decimal"),
    });
  }
  return value;
}

// calc_xxx → calculator_references in app.db, only rows saved in this chat.
function fetchCalcResult(scope: ChatScope, ref: string): number {
  const row = queryOne<{ value: number }>(
    "SELECT value FROM calculator_references WHERE name = ? AND user_id = ? AND session_id = ?",
    [ref, scope.userId, scope.chatSessionId]
  );
  if (!row) {
    throw notFound(ref, "Use only calc_ references returned by earlier reference_calculator calls in this session. Do not guess.");
  }
  return Number(row.value);
}

// A cancelled call stops before the INSERT, so it never leaves an orphan row.
const createDb = (current: ReferenceCalculatorRuntime, scope: ChatScope, signal?: AbortSignal): DatabaseClient => ({
  fetch: async (ref) => (isFirewallPlaceholder(ref) ? fetchPlaceholder(current, scope, ref) : fetchCalcResult(scope, ref)),
  save: async (value) => {
    // Letters, digits and underscores only, so the calculator can parse it back.
    const name = "calc_" + randomBytes(8).toString("hex");
    throwIfAborted(signal);
    execute(
      "INSERT INTO calculator_references (name, value, created_at, user_id, session_id) VALUES (?, ?, ?, ?, ?)",
      [name, value, Date.now(), scope.userId, scope.chatSessionId]
    );
    return name;
  },
});

export async function referenceCalculator(args: z.infer<typeof ReferenceCalculatorSchema>, ctx: ToolContext = {}) {
  const current = runtime;
  if (!current) {
    throw new ToolError("INTERNAL_ERROR", "The calculator is not configured on this server.", {
      cause: new Error("configureReferenceCalculatorRuntime() was not called"),
    });
  }
  // The signed-in caller the agent host sent in _meta (host_context.ts) wins; direct callers fall back to MCP_HOST_*.
  const host = currentCallHost();
  const scope: ChatScope | undefined = host
    ? { userId: host.userId, chatSessionId: host.chatSessionId }
    : current.getHostScope?.();
  if (!scope) {
    throw new ToolError("INTERNAL_ERROR", "The calculator does not know which chat this call belongs to.", {
      cause: new Error("no chat scope in _meta and MCP_HOST_USER_ID / MCP_HOST_SESSION_ID unset"),
    });
  }
  return processReferenceExpression(args.expression, createDb(current, scope, ctx.signal));
}
