
import type { Address, BlockTag, Hex } from "viem";
import {
  encodeAbiParameters,
  keccak256
} from "viem";

import { getPublicClient } from "../clients/viem-client.js";
import type { ReadChainInput } from "../schemas/read-chain.schema.js";

import {
  ReadChainError,
  normalizeReadError,
  validateAddress,
  getBlockReference
} from "./account.reader.js";

import { verifyBlockHashAfterRead } from "./provenance.js";

type NestedMappingOperation = Extract<
  ReadChainInput,
  { operation: "nested_mapping_read" }
>;

type MappingKeyType =
  NestedMappingOperation["keys"][number]["type"];

const MAX_UINT256 = (1n << 256n) - 1n;

function parseUint256(value: string, label: string): bigint {
  let parsed: bigint;

  try {
    parsed = BigInt(value);
  } catch {
    throw new ReadChainError(
      "INVALID_MAPPING_KEY",
      `${label} must be a valid decimal or hexadecimal integer.`
    );
  }

  if (parsed < 0n || parsed > MAX_UINT256) {
    throw new ReadChainError(
      "INVALID_MAPPING_KEY",
      `${label} must fit within uint256.`
    );
  }

  return parsed;
}

function normalizeKey(
  value: string,
  type: MappingKeyType
): string | bigint | boolean | Address | Hex {
  switch (type) {
    case "address":
      return validateAddress(value);

    case "uint256":
      return parseUint256(value, "Mapping key");

    case "bytes32":
      if (!/^0x[a-fA-F0-9]{64}$/.test(value)) {
        throw new ReadChainError(
          "INVALID_MAPPING_KEY",
          "A bytes32 mapping key must contain exactly 32 bytes."
        );
      }

      return value as Hex;

    case "bool":
      if (value !== "true" && value !== "false") {
        throw new ReadChainError(
          "INVALID_MAPPING_KEY",
          "A bool mapping key must be 'true' or 'false'."
        );
      }

      return value === "true";
  }
}

function calculateNextMappingSlot(
  key: string | bigint | boolean | Address | Hex,
  keyType: MappingKeyType,
  previousSlot: bigint
): Hex {
  const encoded = encodeAbiParameters(
    [
      { type: keyType },
      { type: "uint256" }
    ],
    [key, previousSlot] as never
  );

  return keccak256(encoded);
}

function decodeValue(
  rawValue: Hex,
  valueType: NestedMappingOperation["value_type"]
): string | boolean {
  const word = BigInt(rawValue);

  switch (valueType) {
    case "uint256":
      return word.toString();

    case "address":
      return `0x${rawValue.slice(-40)}`;

    case "bool":
      if (word !== 0n && word !== 1n) {
        throw new ReadChainError(
          "INVALID_STORAGE_VALUE",
          "Storage word is not a valid Solidity bool value (0 or 1)."
        );
      }

      return word === 1n;

    case "bytes32":
      return rawValue;
  }
}

export async function readNestedMapping(
  input: NestedMappingOperation
) {
  try {
    const client = getPublicClient(input.chain_id);

    const address = validateAddress(input.contract_address);

    if (!Array.isArray(input.keys) || input.keys.length === 0) {
      throw new ReadChainError(
        "INVALID_MAPPING_KEY",
        "At least one mapping key is required."
      );
    }

    // The initial slot is the Solidity declaration slot.
    let currentSlot = parseUint256(
      input.mapping_slot,
      "Mapping storage slot"
    );

    const normalizedKeys: Array<{
      value: string;
      type: MappingKeyType;
    }> = [];

    // Hash each key with the result of the previous level.
    for (const item of input.keys) {
      const normalizedKey = normalizeKey(
        item.value,
        item.type
      );

      const nextSlot = calculateNextMappingSlot(
        normalizedKey,
        item.type,
        currentSlot
      );

      normalizedKeys.push({
        value: item.value,
        type: item.type
      });

      // A keccak256 hash is a 32-byte value.
      // Interpret it as uint256 for the next mapping level.
      currentSlot = BigInt(nextSlot);
    }

    const derivedSlot =
      `0x${currentSlot.toString(16).padStart(64, "0")}` as Hex;

    const reference = getBlockReference(
      input.block_reference
    );

    let blockNumber: bigint | undefined =
      reference.blockNumber;

    let blockTag: BlockTag | undefined =
      reference.blockTag;

    let blockHash: Hex | null = null;

    let consistency:
      | "pinned_block"
      | "pending_state_not_pinned" = "pinned_block";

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

    const rawValue = await client.getStorageAt({
      address,
      slot: derivedSlot,
      ...blockArgs
    });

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

        mapping_slot:
          `0x${parseUint256(
            input.mapping_slot,
            "Mapping storage slot"
          ).toString(16).padStart(64, "0")}`,

        keys: normalizedKeys,

        derived_storage_slot: derivedSlot,

        value_type: input.value_type,
        raw_value: value,
        decoded_value: decodeValue(
          value,
          input.value_type
        )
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
