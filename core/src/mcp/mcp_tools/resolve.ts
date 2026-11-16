// mcp_tools/resolve.ts
// MCP adapter for the framework-independent, session-scoped Resolve Tool.

import { z } from "zod";

import { ToolError, invalidInput, throwIfAborted } from "../utils/errors.js";
import type { ToolContext } from "../define_tool.js";
import {
  Category,
  type ResolveArguments,
  type ResolveContext,
  type ResolveResponse,
} from "../../tools/resolve_tool/src/types.js";

/** Only these two fields are controlled by the model. */
export const ResolveMcpSchema = z.object({
  placeholder: z.string().min(1).max(128),
  tag: z.enum(Object.values(Category) as [string, ...string[]]),
}).strict();

export type ResolveMcpInput = z.infer<typeof ResolveMcpSchema>;

/** Narrow boundary so the MCP adapter can be tested without constructing storage. */
export interface ResolveCaller {
  call(argumentsValue: unknown, contextValue: unknown): Promise<ResolveResponse>;
}

export interface ResolveMcpRuntime {
  resolver: ResolveCaller;
  /** Authenticated host context; never populated from MCP arguments. */
  getContext(): Promise<ResolveContext> | ResolveContext;
}

let runtime: ResolveMcpRuntime | undefined;

/**
 * Called by the trusted composition layer before the MCP tool is used.
 * Keeping this wiring outside the tool prevents userId/sessionId/source from
 * becoming model-controlled arguments.
 */
export function configureResolveMcpRuntime(configuredRuntime: ResolveMcpRuntime): void {
  runtime = configuredRuntime;
}

/** Test-only reset for isolation between node:test cases. */
export function resetResolveMcpRuntimeForTests(): void {
  runtime = undefined;
}

export async function resolveMcp(input: ResolveMcpInput, ctx: ToolContext = {}): Promise<ResolveResponse> {
  const parsed = ResolveMcpSchema.safeParse(input);
  if (!parsed.success) throw invalidInput(parsed.error);

  if (!runtime) {
    throw new ToolError(
      "INTERNAL_ERROR",
      "Resolve tool is not configured on this server.",
      { cause: new Error("configureResolveMcpRuntime() was not called") },
    );
  }

  const context = await runtime.getContext();
  // Last point to stop. Once the resolver starts, it runs to the end: its
  // write is one atomic, idempotent transaction, so finishing it is safe.
  throwIfAborted(ctx.signal);
  const args: ResolveArguments = {
    placeholder: parsed.data.placeholder,
    tag: parsed.data.tag as ResolveArguments["tag"],
  };
  return runtime.resolver.call(args, context);
}
