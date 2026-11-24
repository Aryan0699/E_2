// define_tool.ts
// Wraps a plain async function as an MCP tool. Every tool goes through here,
// which is what keeps success and error results uniform.

import { randomUUID } from "node:crypto";
import type { z, ZodRawShape } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { recordToolAbort } from "../repositories/tool-aborts.repository.js";
import { ToolError, cancelled, causeChain, throwIfAborted, toToolError } from "./utils/errors.js";
import { HOST_META_KEY, callHostScope, parseCallHost } from "./host_context.js";

/** Per-call context the server hands every handler. */
export interface ToolContext {
  /** Aborted when the client cancels the call or the connection closes. */
  signal?: AbortSignal;
}

/** The parts of the SDK's per-request `extra` that tools use. */
export interface ToolCallExtra {
  signal?: AbortSignal;
  requestId?: string | number;
  /** The request's `_meta`: carries the signed-in caller (host_context.ts), written by the agent host. */
  _meta?: Record<string, unknown>;
}

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: ZodRawShape;
  /** True if the tool reads or writes the database; its aborts are also recorded in tool_aborts. */
  usesDb: boolean;
  run: (args: any, extra?: ToolCallExtra) => Promise<CallToolResult>;
}

export function defineTool<S extends ZodRawShape, R>(def: {
  name: string;
  description: string;
  inputSchema: S;
  /** Set for tools that use the database: their aborts are stored in tool_aborts, not only logged. */
  usesDb?: boolean;
  handler: (args: z.infer<z.ZodObject<S>>, ctx: ToolContext) => Promise<R>;
}): ToolDef {
  const usesDb = def.usesDb === true;
  return {
    name: def.name,
    description: def.description,
    inputSchema: def.inputSchema,
    usesDb,
    run: async (args, extra) => {
      const signal = extra?.signal;
      const started = performance.now();
      try {
        throwIfAborted(signal);
        const host = parseCallHost(extra?._meta);
        if (host === null) {
          throw new ToolError("INTERNAL_ERROR", "This call's user context is invalid.", {
            cause: new Error(`malformed ${HOST_META_KEY} in _meta`),
          });
        }
        const result = await callHostScope(host, () => def.handler(args, signal ? { signal } : {}));
        // Finished after the client cancelled: the SDK drops this result, so the
        // client never sees it. Treat it as aborted so it is printed and recorded.
        throwIfAborted(signal);
        const text = typeof result === "string" ? result : JSON.stringify(result, null, 2);
        return { content: [{ type: "text", text }] };
      } catch (e) {
        // Whatever a cancelled call threw (a network error, a teardown failure),
        // report it as CANCELLED so it is never mistaken for an upstream failure.
        const isAborted = Boolean(signal?.aborted);
        const err = isAborted ? cancelled(e) : toToolError(e);
        const requestId = randomUUID();
        const error = { ...err.toPayload(), requestId };

        if (err.code === "CANCELLED") {
          reportAbort(def.name, usesDb, extra, Math.round(performance.now() - started));
        }

        // When aborted turns the error into CANCELLED, if the original error was not itself
        // a ToolError or AbortError, log at level "warn" instead of "info".
        const isExpectedAbort =
          err.code === "CANCELLED" &&
          (e instanceof ToolError || (e instanceof Error && e.name === "AbortError") || e === undefined);
        const level =
          err.code === "INTERNAL_ERROR"
            ? "error"
            : err.code === "CANCELLED"
              ? isExpectedAbort
                ? "info"
                : "warn"
              : "warn";

        // Full detail goes to the server log (stderr only: stdout carries the protocol)
        console.error(
          JSON.stringify({
            level,
            tool: def.name,
            ...error,
            causes: causeChain(err.cause),
            ...(isAborted ? { originalError: causeChain(e) } : {}),
          })
        );

        // Safe payload with matching requestId goes to the client
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ error }, null, 2) }],
          structuredContent: { error },
        };
      }
    },
  };
}

/**
 * Prints one `tool_aborted` line for every aborted call (read-only tools too) and,
 * for tools that use the database, also stores it in tool_aborts. Never throws:
 * failing to record an abort must not change the call's result.
 */
function reportAbort(tool: string, usesDb: boolean, extra: ToolCallExtra | undefined, durationMs: number): void {
  const requestId = extra?.requestId ?? null;
  let recorded: boolean | "failed" = false;
  if (usesDb) {
    try {
      recordToolAbort({ tool, requestId, reason: extra?.signal?.reason, durationMs });
      recorded = true;
    } catch (e) {
      recorded = "failed";
      console.error(
        JSON.stringify({
          level: "error",
          event: "tool_abort_record_failed",
          tool,
          requestId,
          cause: e instanceof Error ? (e.stack ?? e.message) : String(e),
        })
      );
    }
  }
  console.error(JSON.stringify({ level: "info", event: "tool_aborted", tool, requestId, durationMs, usesDb, recorded }));
}
