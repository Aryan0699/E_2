import { z } from "zod";
import type { PublicClient } from "viem";
import { classifyError, type ReadErrorReason, type ToolErrorPayload } from "../errors.js";

export const AddressSchema = z.string().regex(/^0x[a-fA-F0-9]{40}$/);
export const HashSchema = z.string().regex(/^0x[a-fA-F0-9]{64}$/);
export const BlockRefSchema = z.union([
  z.enum(["latest", "pending", "safe", "finalized", "earliest"]),
  z.number().int().nonnegative(),
]);

export function jsonSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (_key, v) =>
    typeof v === "bigint" ? v.toString() : v
  )) as T;
}

export async function resolveBlock(client: PublicClient, ref?: z.infer<typeof BlockRefSchema>) {
  if (ref === "pending") return { blockNumber: null, blockHash: null, blockTag: "pending" as const };
  const block = ref === undefined
    ? await client.getBlock({ blockTag: "latest" })
    : typeof ref === "number"
      ? await client.getBlock({ blockNumber: BigInt(ref) })
      : await client.getBlock({ blockTag: ref });
  if (block.number === null || block.hash === null) {
    throw new Error("Block provenance unavailable for this reference");
  }
  return { blockNumber: block.number, blockHash: block.hash, blockTag: undefined };
}

export function success<T>(operation: string, chain_id: number, data: T, provenance?: unknown) {
  return { success: true as const, operation, chain_id, data: jsonSafe(data), ...(provenance ? { provenance: jsonSafe(provenance) } : {}) };
}

export interface ReadFailure {
  success: false;
  operation: string;
  chain_id: number | null;
  data: null;
  /** Precise internal cause (e.g. RPC_TIMEOUT). Safe, but for logs/tests: the MCP client only gets `error`. */
  reason: ReadErrorReason;
  /** Exactly the shared MCP error payload (core/src/mcp/utils/errors.ts). */
  error: ToolErrorPayload;
  /** Original error, for server-side logs only. Non-enumerable: JSON.stringify never includes it. */
  readonly cause?: unknown;
}

export function failure(operation: string, chain_id: number | null, error: unknown): ReadFailure {
  const err = classifyError(error);
  const toolError = err.toToolError();
  const result: ReadFailure = {
    success: false, operation, chain_id, data: null, reason: err.reason, error: toolError.toPayload(),
  };
  Object.defineProperty(result, "cause", { value: toolError.cause, enumerable: false });
  return result;
}

/** chain_id from unvalidated input, without throwing on null / non-object input. */
export function rawChainId(raw: unknown): number | null {
  const id = (raw as { chain_id?: unknown } | null | undefined)?.chain_id;
  return typeof id === "number" ? id : null;
}

export async function safeRead<T>(operation: string, chainId: number, fn: () => Promise<T>): Promise<T | ReadFailure> {
  try { return await fn(); }
  catch (error) { return failure(operation, chainId, error); }
}
