import { z } from "zod";
import { encodeAbiParameters, keccak256 } from "viem";
import { ReadChainError } from "../errors.js";
import { getPublicClient } from "../clients/viem-client.js";
import { AddressSchema, BlockRefSchema, resolveBlock, safeRead, success, failure, rawChainId } from "./common.js";

const KeySchema = z.object({
  key: z.string().min(1),
  key_type: z.enum(["address", "uint256", "bytes32", "bool"]),
});
export const StorageReadSchema = z.object({
  chain_id: z.number().int().positive(),
  contract_address: AddressSchema,
  action: z.enum(["raw_slot", "mapping_slot", "nested_mapping_slot", "account_proof"]),
  slot: z.string().regex(/^(0x[0-9a-fA-F]{1,64}|[0-9]+)$/).optional(),
  mapping_base_slot: z.string().regex(/^(0x[0-9a-fA-F]+|[0-9]+)$/).optional(),
  mapping_keys: z.array(KeySchema).min(1).max(5).optional(),
  block_reference: BlockRefSchema.optional(),
}).superRefine((v, ctx) => {
  if (v.action === "raw_slot" && v.slot === undefined) ctx.addIssue({ code: "custom", message: "raw_slot requires slot" });
  if ((v.action === "mapping_slot" || v.action === "nested_mapping_slot") && (!v.mapping_base_slot || !v.mapping_keys?.length)) ctx.addIssue({ code: "custom", message: "mapping read requires mapping_base_slot and mapping_keys" });
});
export type StorageReadInput = z.input<typeof StorageReadSchema>;

function toWord(key: { key: string; key_type: string }): `0x${string}` {
  switch (key.key_type) {
    case "address": return encodeAbiParameters([{ type: "address" }], [key.key as `0x${string}`]);
    case "uint256": return encodeAbiParameters([{ type: "uint256" }], [BigInt(key.key)]);
    case "bool": return encodeAbiParameters([{ type: "bool" }], [key.key === "true"]);
    case "bytes32": return key.key as `0x${string}`;
    default: throw new Error("Unsupported mapping key type");
  }
}

export async function storageRead(raw: StorageReadInput) {
  const parsed = StorageReadSchema.safeParse(raw);
  if (!parsed.success) return failure("storage_read", rawChainId(raw), parsed.error);
  const input = parsed.data;
  return safeRead("storage_read", input.chain_id, async () => {
    const client = getPublicClient(input.chain_id);
    // Pin every read to the requested block (default: latest), like account_read.
    const ctx = await resolveBlock(client, input.block_reference);
    const blockArgs = ctx.blockTag === "pending" ? { blockTag: "pending" as const } :
      ctx.blockNumber !== null ? { blockNumber: ctx.blockNumber } : {};
    const provenance = { block_number: ctx.blockNumber, block_hash: ctx.blockHash, state_pinned: ctx.blockNumber !== null };
    if (input.action === "account_proof") {
      const proof = await client.request({
        method: "eth_getProof",
        params: [input.contract_address, [], ctx.blockNumber !== null ? `0x${ctx.blockNumber.toString(16)}` : "pending"],
      } as any);
      return success("storage_read", input.chain_id, { address: input.contract_address, proof }, provenance);
    }
    let slot: `0x${string}`;
    if (input.action === "raw_slot") {
      const n = BigInt(input.slot!);
      if (n < 0n || n >= 1n << 256n) throw new ReadChainError("INVALID_INPUT", { details: [{ field: "slot", issue: "must fit in uint256" }] });
      slot = `0x${n.toString(16).padStart(64, "0")}`;
    } else {
      let current = BigInt(input.mapping_base_slot!);
      for (const key of input.mapping_keys!) {
        const encoded = encodeAbiParameters(
          [{ type: key.key_type as any }, { type: "uint256" }],
          [key.key_type === "address" ? key.key as `0x${string}` :
           key.key_type === "uint256" ? BigInt(key.key) :
           key.key_type === "bool" ? key.key === "true" : key.key as `0x${string}`, current]
        );
        current = BigInt(keccak256(encoded));
      }
      slot = `0x${current.toString(16).padStart(64, "0")}`;
    }
    const value = await client.getStorageAt({ address: input.contract_address as `0x${string}`, slot, ...blockArgs });
    return success("storage_read", input.chain_id, {
      contract_address: input.contract_address, action: input.action,
      slot, raw_value: value ?? `0x${"0".repeat(64)}`,
    }, provenance);
  });
}
