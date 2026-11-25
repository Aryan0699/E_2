// host_context.ts
// The signed-in caller of ONE tool call. The agent host (never the model) puts it in the MCP request's `_meta`
// under HOST_META_KEY; defineTool parses it and runs the handler inside callHostScope, so the tools that act for a
// user read it with currentCallHost() instead of a fixed identity for the whole server process.
//
// The model only controls tool arguments, never `_meta`, so it cannot choose whose identity a call runs under.

import { AsyncLocalStorage } from "node:async_hooks";
import { z } from "zod";

/** The `_meta` key the agent host writes. Keep in sync with agents/openai-sdk (resolving-mcp-server.ts). */
export const HOST_META_KEY = "wallet-agent/host";

const Id = z.string().trim().min(1).max(1024);

const CallHostSchema = z.object({
  userId: Id,
  chatSessionId: Id,
  /** The wallet the user signed in with (SIWE). */
  walletAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  /** The chain the wallet signed in on (SIWE). */
  walletChainId: z.number().int().positive().safe().optional(),
  /** The chat turn this call belongs to: the trace id from the chat screen to the transaction. */
  turnId: Id.optional(),
  transactionMode: z.enum(['simulate_only', 'send']).optional(),
  expectedTransactionSteps: z.number().int().min(0).max(10).optional(),
});

export type CallHost = z.infer<typeof CallHostSchema>;

const scope = new AsyncLocalStorage<CallHost | undefined>();

/** The host of the current tool call, or undefined (e.g. the CLI, which uses MCP_HOST_* instead). */
export function currentCallHost(): CallHost | undefined {
  return scope.getStore();
}

/** Runs `fn` with `host` as the current call's host. */
export function callHostScope<T>(host: CallHost | undefined, fn: () => Promise<T>): Promise<T> {
  return scope.run(host, fn);
}

/**
 * Reads the host from a request's `_meta`. A missing key means "no host" (undefined); a present but malformed one
 * is rejected (null), so a broken host never silently falls back to another identity.
 */
export function parseCallHost(meta: unknown): CallHost | undefined | null {
  if (!meta || typeof meta !== "object") return undefined;
  const raw = (meta as Record<string, unknown>)[HOST_META_KEY];
  if (raw === undefined) return undefined;
  const parsed = CallHostSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
