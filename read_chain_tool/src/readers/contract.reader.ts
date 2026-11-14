
import type { Abi, BlockTag } from "viem";
import {
  encodeFunctionData,
  decodeFunctionResult
} from "viem";

import { getPublicClient } from "../clients/viem-client.js";
import type { ReadChainInput } from "../schemas/read-chain.schema.js";
/**
 * Verifies that the block number still resolves to the
 * same canonical block hash after an RPC read.
 *
 * This detects reorgs visible at the post-read check.
 */
import { verifyBlockHashAfterRead } from "./provenance.js";

import {
  ReadChainError,
  normalizeReadError,
  validateAddress,
  getBlockReference,
  classifyCode
} from "./account.reader.js";

type ContractCodeOperation = Extract<
  ReadChainInput,
  { operation: "contract_code" }
>;

type ContractReadOperation = Extract<
  ReadChainInput,
  { operation: "contract_read" }
>;

type RuntimeAbiFunction = {
  type: "function";
  name: string;
  stateMutability: string;
  inputs?: Array<{
    name?: string;
    type: string;
  }>;
  outputs?: Array<{
    name?: string;
    type: string;
  }>;
};

function serializeResult(value: unknown): unknown {
  if (
    typeof value === "bigint" ||
    typeof value === "number"
  ) {
    return value.toString();
  }

  if (Array.isArray(value)) {
    return value.map(serializeResult);
  }

  if (value !== null && typeof value === "object") {
    const result: Record<string, unknown> = {};

    for (const [key, item] of Object.entries(value)) {
      result[key] = serializeResult(item);
    }

    return result;
  }

  return value;
}




function isAbiFunction(
  entry: unknown
): entry is RuntimeAbiFunction {
  if (entry === null || typeof entry !== "object") {
    return false;
  }

  const candidate = entry as Record<string, unknown>;

  return (
    candidate.type === "function" &&
    typeof candidate.name === "string" &&
    typeof candidate.stateMutability === "string" &&
    (
      candidate.inputs === undefined ||
      Array.isArray(candidate.inputs)
    ) &&
    (
      candidate.outputs === undefined ||
      Array.isArray(candidate.outputs)
    )
  );
}

export async function readContractCode(
  input: ContractCodeOperation
) {
  try {
    const client = getPublicClient(input.chain_id);

    const address = validateAddress(input.contract_address);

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

    // Pending state cannot be pinned to a mined block hash.
    if (blockTag === "pending") {
      consistency = "pending_state_not_pinned";
    } else {
      // Resolve the requested block once.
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

      // Pin the bytecode read to this exact block.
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

    const code = await client.getCode({
    address,
    ...blockArgs
    });

    // Verify that the block hash did not change during the read.
    if (blockNumber !== undefined && blockHash !== null) {
    await verifyBlockHashAfterRead(
        client,
        blockNumber,
        blockHash
    );
    }

const bytecode = code ?? "0x";

    return {
      success: true,
      operation: input.operation,
      chain_id: input.chain_id,

      data: {
        contract_address: address,
        bytecode,
        bytecode_length_bytes:
          bytecode === "0x"
            ? 0
            : (bytecode.length - 2) / 2,
        code_kind: classifyCode(code),
        is_empty: bytecode === "0x"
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

/**
 * Performs a strictly read-only ABI-based contract call.
 *
 * Only `view` and `pure` functions are accepted.
 * The call is executed through eth_call, never a transaction.
 */
export async function readContractRead(
  input: ContractReadOperation
) {
  try {
    const client = getPublicClient(input.chain_id);

    const address = validateAddress(input.contract_address);

    // Validate the supplied ABI.
    if (
      !Array.isArray(input.abi) ||
      input.abi.length === 0
    ) {
      throw new ReadChainError(
        "INVALID_ABI",
        "A non-empty contract ABI is required."
      );
    }

    const abiFunctions = input.abi.filter(isAbiFunction);

    if (abiFunctions.length === 0) {
      throw new ReadChainError(
        "INVALID_ABI",
        "The supplied ABI contains no valid function entries."
      );
    }

    // Find functions with the requested name.
    const namedFunctions = abiFunctions.filter(
      (entry) => entry.name === input.function_name
    );

    if (namedFunctions.length === 0) {
      throw new ReadChainError(
        "FUNCTION_NOT_FOUND",
        `Function '${input.function_name}' was not found in the supplied ABI.`
      );
    }

    // Reject state-changing functions.
    const readOnlyFunctions = namedFunctions.filter(
      (entry) =>
        entry.stateMutability === "view" ||
        entry.stateMutability === "pure"
    );

    if (readOnlyFunctions.length === 0) {
      throw new ReadChainError(
        "FUNCTION_NOT_READ_ONLY",
        `Function '${input.function_name}' is not marked view or pure.`
      );
    }

    const args = input.arguments ?? [];

    // Resolve overloads by attempting ABI encoding.
    const matchingFunctions: Array<{
      abi: RuntimeAbiFunction;
      calldata: `0x${string}`;
    }> = [];

    for (const candidate of readOnlyFunctions) {
      const expectedInputs = candidate.inputs?.length ?? 0;

      if (expectedInputs !== args.length) {
        continue;
      }

      try {
        const calldata = encodeFunctionData({
          abi: [candidate] as unknown as Abi,
          functionName: candidate.name,
          args: args as never
        });

        matchingFunctions.push({
          abi: candidate,
          calldata
        });
      } catch {
        // This candidate did not match the supplied arguments.
      }
    }

    if (matchingFunctions.length === 0) {
      throw new ReadChainError(
        "ABI_ENCODING_FAILED",
        `Could not encode '${input.function_name}' using the supplied arguments. Check the argument count and types.`
      );
    }

    if (matchingFunctions.length > 1) {
      throw new ReadChainError(
        "AMBIGUOUS_FUNCTION",
        `Multiple overloads of '${input.function_name}' match the supplied arguments. The function cannot be resolved safely.`
      );
    }

    const selected = matchingFunctions[0];

    // Resolve the requested block and establish provenance.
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

    // Execute eth_call at the resolved state.
    const callResult = await client.call({
      to: address,
      data: selected.calldata,
      ...blockArgs
    });

    // Verify that the block hash did not change during eth_call.
if (blockNumber !== undefined && blockHash !== null) {
  await verifyBlockHashAfterRead(
    client,
    blockNumber,
    blockHash
  );
}

    const outputDefinitions = selected.abi.outputs ?? [];

    let decodedResult: unknown = null;

    if (outputDefinitions.length > 0) {
      if (!callResult.data) {
        throw new ReadChainError(
          "RPC_READ_FAILED",
          "The contract call returned no data despite declaring outputs."
        );
      }

      decodedResult = decodeFunctionResult({
        abi: [selected.abi] as unknown as Abi,
        functionName: selected.abi.name,
        data: callResult.data
      });
    }

    return {
      success: true,
      operation: input.operation,
      chain_id: input.chain_id,

      data: {
        contract_address: address,
        function_name: selected.abi.name,
        state_mutability: selected.abi.stateMutability,

        arguments: serializeResult(args),

        outputs: outputDefinitions,

        result: serializeResult(decodedResult),

        raw_return_data: callResult.data ?? "0x"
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
