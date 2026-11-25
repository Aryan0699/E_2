import { z } from "zod";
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
      "Expression over references and/or raw numbers, e.g. <Placeholder_Number1> * 0.02808826, " +
        "(<Placeholder_Number1> + <Placeholder_Number2>) * 10^18 or <Placeholder_Number1> >= <Placeholder_Number2>."
    ),
});

/**
 * Trusted wiring, set by the host at startup (never from tool arguments).
 *
 * Placeholders are resolved by calling the reference gate (core/src/chat/reference-gate.ts)
 * from inside the calculator: the same function the agent wrapper uses for every other tool,
 * so lookup rules and session scoping are identical.
 */
export interface ReferenceCalculatorRuntime {
  readonly gate: Pick<ReferenceGate, "resolveArgs">;
  /**
   * Reserves the next number placeholder name (<Placeholder_NumberN>) for this chat from the vault's
   * durable counter (VaultRepository.reserveIndex), so results follow the same schema as firewall
   * placeholders and never collide with them. The value itself is stored in calculator_references.
   */
  reserveNumberName(scope: ChatScope): string;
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

/**
 * A calculator result saved in this chat (calculator_references in app.db), or undefined.
 * Results are named like firewall placeholders (<Placeholder_Number7>), so this is checked first:
 * the shared vault counter guarantees a name is either a calculator result or a firewall value, never both.
 */
export function findCalcResult(scope: ChatScope, name: string): number | undefined {
  const row = queryOne<{ value: number }>(
    "SELECT value FROM calculator_references WHERE name = ? AND user_id = ? AND session_id = ?",
    [name, scope.userId, scope.chatSessionId]
  );
  return row ? Number(row.value) : undefined;
}

// Reserves the result's name from the vault's number counter: <Placeholder_NumberN>.
function reserveResultName(current: ReferenceCalculatorRuntime, scope: ChatScope): string {
  try {
    return current.reserveNumberName(scope);
  } catch (cause) {
    throw new ToolError("INTERNAL_ERROR", "Could not save the calculation result.", { cause });
  }
}

// A cancelled call stops before reserving a name and before the INSERT, so it never leaves an orphan row.
const createDb = (current: ReferenceCalculatorRuntime, scope: ChatScope, signal?: AbortSignal): DatabaseClient => ({
  fetch: async (ref) => {
    // 1. An earlier calculator result in this chat.
    const saved = findCalcResult(scope, ref);
    if (saved !== undefined) return saved;
    // 2. A firewall number placeholder from the user's message (vault, via the reference gate).
    if (isFirewallPlaceholder(ref)) return fetchPlaceholder(current, scope, ref);
    throw notFound(ref, "Use only <Placeholder_NumberN> placeholders from this chat. Do not guess.");
  },
  save: async (value) => storeNumber(current, scope, value, signal),
});

function storeNumber(current: ReferenceCalculatorRuntime, scope: ChatScope, value: number, signal?: AbortSignal): string {
  throwIfAborted(signal);
  const name = reserveResultName(current, scope);
  // An index reserved here but not stored (cancelled now) is only a gap in the numbering.
  throwIfAborted(signal);
  execute(
    "INSERT INTO calculator_references (name, value, created_at, user_id, session_id) VALUES (?, ?, ?, ?, ?)",
    [name, value, Date.now(), scope.userId, scope.chatSessionId]
  );
  return name;
}

/** The chat this call belongs to: the host's _meta caller, else MCP_HOST_* (undefined if neither). */
function callScope(current: ReferenceCalculatorRuntime): ChatScope | undefined {
  const host = currentCallHost();
  return host ? { userId: host.userId, chatSessionId: host.chatSessionId } : current.getHostScope?.();
}

/**
 * Saves a number another tool read (e.g. a read_chain balance) like a calculator result and returns its
 * <Placeholder_NumberN>, so the model never sees the value but can pass it to later tools or the calculator.
 * Undefined when there is no chat to save it in (calculator not configured, or no caller scope).
 */
export function saveNumberReference(value: number, signal?: AbortSignal): string | undefined {
  const current = runtime;
  const scope = current && callScope(current);
  if (!current || !scope) return undefined;
  return storeNumber(current, scope, value, signal);
}

export async function referenceCalculator(args: z.infer<typeof ReferenceCalculatorSchema>, ctx: ToolContext = {}) {
  const current = runtime;
  if (!current) {
    throw new ToolError("INTERNAL_ERROR", "The calculator is not configured on this server.", {
      cause: new Error("configureReferenceCalculatorRuntime() was not called"),
    });
  }
  // The signed-in caller the agent host sent in _meta (host_context.ts) wins; direct callers fall back to MCP_HOST_*.
  const scope = callScope(current);
  if (!scope) {
    throw new ToolError("INTERNAL_ERROR", "The calculator does not know which chat this call belongs to.", {
      cause: new Error("no chat scope in _meta and MCP_HOST_USER_ID / MCP_HOST_SESSION_ID unset"),
    });
  }
  return processReferenceExpression(args.expression, createDb(current, scope, ctx.signal));
}
