import type { BlockTag } from "viem";

import { getPublicClient } from "../clients/viem-client.js";
import type { ReadChainInput } from "../schemas/read-chain.schema.js";

import {
  ReadChainError,
  normalizeReadError,
  validateAddress,
  getBlockReference
} from "./account.reader.js";

import { verifyBlockHashAfterRead } from "./provenance.js";

type StorageReadOperation = Extract<
  ReadChainInput,
  { operation: "storage_read" }
>;

export async function readStorage(
  input: StorageReadOperation
) {
  try {
    const client = getPublicClient(input.chain_id);

    const address = validateAddress(input.contract_address);

    // A storage slot must be exactly 32 bytes.
    if (!/^0x[a-fA-F0-9]{64}$/.test(input.slot)) {
      throw new ReadChainError(
        "INVALID_STORAGE_SLOT",
        "Storage slot must be a 32-byte hexadecimal value."
      );
    }

    const reference = getBlockReference(
      input.block_reference
    );

    let blockNumber: bigint | undefined =
      reference.blockNumber;

    let blockTag: BlockTag | undefined =
      reference.blockTag;

    let blockHash: `0x${string}` | null = null;

    let consistency:
      | "pinned_block"
      | "pending_state_not_pinned" = "pinned_block";

    // Resolve mined state to a concrete block.
    if (blockTag === "pending") {
      consistency = "pending_state_not_pinned";
    } else {
      const block =
        blockNumber !== undefined
          ? await client.getBlock({ blockNumber })
          : await client.getBlock({
              blockTag: blockTag ?? "latest"
            });

      if (block.number === null || block.hash === null) {
        throw new ReadChainError(
          "BLOCK_PROVENANCE_UNAVAILABLE",
          "The RPC provider did not return complete block provenance."
        );
      }

      blockNumber = block.number;
      blockHash = block.hash;
      blockTag = undefined;
    }

    const blockArgs =
      blockNumber !== undefined
        ? { blockNumber }
        : blockTag === "pending"
          ? { blockTag: "pending" as const }
          : {};

    // Read the raw EVM storage word.
    const rawValue = await client.getStorageAt({
      address,
      slot: input.slot as `0x${string}`,
      ...blockArgs
    });

    // Verify mined block provenance after the read.
    if (blockNumber !== undefined && blockHash !== null) {
      await verifyBlockHashAfterRead(
        client,
        blockNumber,
        blockHash
      );
    }

    const value = rawValue ?? `0x${"0".repeat(64)}`;

    return {
      success: true,
      operation: input.operation,
      chain_id: input.chain_id,

      data: {
        contract_address: address,
        slot: input.slot,
        value,
        value_bytes: 32,
        is_zero: BigInt(value) === 0n
      },

      provenance: {
        block_reference:
          input.block_reference ?? "latest",
        block_number:
          blockNumber?.toString() ?? null,
        block_hash: blockHash,
        consistency,
        block_hash_verified_after_read:
          blockNumber !== undefined && blockHash !== null
      }
    };
  } catch (error) {
    throw normalizeReadError(error);
  }
}
