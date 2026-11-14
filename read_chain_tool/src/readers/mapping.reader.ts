
import type { BlockTag, Address, Hex } from "viem";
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

type MappingReadOperation = Extract<
  ReadChainInput,
  { operation: "mapping_read" }
>;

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

function normalizeMappingKey(
  key: string,
  keyType: MappingReadOperation["key_type"]
): string | bigint | boolean | Address | Hex {
  switch (keyType) {
    case "address":
      return validateAddress(key);

    case "uint256":
      return parseUint256(key, "Mapping key");

    case "bytes32":
      if (!/^0x[a-fA-F0-9]{64}$/.test(key)) {
        throw new ReadChainError(
          "INVALID_MAPPING_KEY",
          "A bytes32 mapping key must contain exactly 32 bytes."
        );
      }
      return key as Hex;

    case "bool":
      if (key !== "true" && key !== "false") {
        throw new ReadChainError(
          "INVALID_MAPPING_KEY",
          "A bool mapping key must be 'true' or 'false'."
        );
      }
      return key === "true";
  }
}

function calculateMappingSlot(
  key: string | bigint | boolean | Address | Hex,
  keyType: MappingReadOperation["key_type"],
  mappingSlot: bigint
): Hex {
  const encoded = encodeAbiParameters(
    [
      { type: keyType },
      { type: "uint256" }
    ],
    [key, mappingSlot] as never
  );

  return keccak256(encoded);
}

function decodeMappingValue(
  rawValue: Hex,
  valueType: MappingReadOperation["value_type"]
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

export async function readMapping(
  input: MappingReadOperation
) {
  try {
    const client = getPublicClient(input.chain_id);

    const address = validateAddress(input.contract_address);

    // Validate and normalize the mapping's declared storage slot.
    const mappingSlot = parseUint256(
      input.mapping_slot,
      "Mapping storage slot"
    );

    // Normalize the key according to its declared Solidity type.
    const normalizedKey = normalizeMappingKey(
      input.key,
      input.key_type
    );

    // Solidity mapping formula:
    // keccak256(abi.encode(key, mappingSlot))
    const derivedSlot = calculateMappingSlot(
      normalizedKey,
      input.key_type,
      mappingSlot
    );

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

        mapping_slot: `0x${mappingSlot.toString(16).padStart(64, "0")}`,

        key: String(input.key),
        key_type: input.key_type,

        derived_storage_slot: derivedSlot,

        value_type: input.value_type,
        raw_value: value,
        decoded_value: decodeMappingValue(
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
