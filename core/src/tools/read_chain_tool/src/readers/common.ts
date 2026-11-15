import { z } from "zod";
import type { PublicClient } from "viem";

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

export function failure(operation: string, chain_id: number, error: unknown) {
  return {
    success: false as const, operation, chain_id, data: null,
    error: { code: "RPC_READ_FAILED", message: error instanceof Error ? error.message : String(error) },
  };
}

export async function safeRead<T>(operation: string, chainId: number, fn: () => Promise<T>) {
  try { return await fn(); }
  catch (error) { return failure(operation, chainId, error); }
}
