
import {
  formatEther,
  isAddress,
  type Address,
  type BlockTag
} from "viem";

import { getPublicClient } from "../clients/viem-client.js";
import type { ReadChainInput } from "../schemas/read-chain.schema.js";

type AccountOperation = Extract<
  ReadChainInput,
  {
    operation:
      | "account_balance"
      | "account_nonce"
      | "account_code"
      | "account_overview";
     
  }
>;

export type ReadBlockReference = {
  blockNumber?: bigint;
  blockTag?: BlockTag;
};

export type ReadChainErrorCode =
  | "INVALID_ADDRESS"
  | "BLOCK_HASH_REFERENCE_NOT_SUPPORTED"
  | "BLOCK_PROVENANCE_UNAVAILABLE"
  | "BLOCK_NOT_FOUND"
  | "HISTORICAL_STATE_UNAVAILABLE"
  | "RPC_READ_FAILED"
  | "INVALID_ABI"
  | "FUNCTION_NOT_FOUND"
  | "FUNCTION_NOT_READ_ONLY"
  | "AMBIGUOUS_FUNCTION"
  | "ABI_ENCODING_FAILED"
  | "BLOCK_REORG_DETECTED"
  | "INVALID_STORAGE_SLOT"
  | "INVALID_MAPPING_KEY"
  | "INVALID_STORAGE_VALUE"
  | "INVALID_INPUT";

export class ReadChainError extends Error {
  readonly code: ReadChainErrorCode;
  readonly cause: unknown;

  constructor(
    code: ReadChainErrorCode,
    message: string,
    cause?: unknown
  ) {
    super(message);
    this.name = "ReadChainError";
    this.code = code;
    this.cause = cause;
  }
}

/**
 * Viem errors can wrap the useful RPC error inside cause/details.
 * Collect nested messages so classification does not depend only
 * on the outer Error.message.
 */
function getErrorText(error: unknown): string {
  const parts: string[] = [];
  const visited = new Set<unknown>();

  let current: unknown = error;

  for (let depth = 0; depth < 8; depth++) {
    if (
      current === null ||
      typeof current !== "object" ||
      visited.has(current)
    ) {
      break;
    }

    visited.add(current);

    const item = current as Record<string, unknown>;

    for (const key of [
      "name",
      "message",
      "shortMessage",
      "details",
      "code"
    ]) {
      const value = item[key];

      if (
        typeof value === "string" ||
        typeof value === "number"
      ) {
        parts.push(String(value));
      }
    }

    const metaMessages = item.metaMessages;

    if (Array.isArray(metaMessages)) {
      parts.push(
        ...metaMessages.filter(
          (value): value is string =>
            typeof value === "string"
        )
      );
    }

    current = item.cause;
  }

  if (typeof error === "string") {
    parts.push(error);
  }

  return parts.join(" | ").toLowerCase();
}

export function normalizeReadError(error: unknown): ReadChainError {
  if (error instanceof ReadChainError) {
    return error;
  }

  const text = getErrorText(error);

  if (
    text.includes("historical state") &&
    (
      text.includes("not available") ||
      text.includes("unavailable") ||
      text.includes("missing")
    )
  ) {
    return new ReadChainError(
      "HISTORICAL_STATE_UNAVAILABLE",
      "The RPC provider cannot serve state for the requested historical block.",
      error
    );
  }

  if (
    text.includes("could not be found") ||
    text.includes("block not found") ||
    text.includes("header not found") ||
    text.includes("unknown block")
  ) {
    return new ReadChainError(
      "BLOCK_NOT_FOUND",
      "The requested block could not be found by the RPC provider.",
      error
    );
  }

  return new ReadChainError(
    "RPC_READ_FAILED",
    "The RPC provider failed to complete the requested read.",
    error
  );
}

export function validateAddress(address: string): Address {
  if (!isAddress(address)) {
    throw new ReadChainError(
      "INVALID_ADDRESS",
      "The supplied address is not a valid EVM address."
    );
  }

  return address;
}

export function getBlockReference(
  reference: ReadChainInput["block_reference"]
): ReadBlockReference {
  if (reference === undefined) {
    return {};
  }

  if (typeof reference === "number") {
    return { blockNumber: BigInt(reference) };
  }

  if (typeof reference === "string") {
    return { blockTag: reference };
  }

  throw new ReadChainError(
    "BLOCK_HASH_REFERENCE_NOT_SUPPORTED",
    "Block-hash references are not supported by this reader yet."
  );
}

export function classifyCode(code: string | undefined): string {
  if (!code || code === "0x") {
    return "no_code";
  }

  // EIP-7702 delegation designations begin with 0xef0100.
  if (code.startsWith("0xef0100")) {
    return "eip7702_delegation_designation";
  }

  return "nonempty_code";
}

export async function readAccount(input: AccountOperation) {
  try {
    const client = getPublicClient(input.chain_id);
    const address = validateAddress(input.address);
    const reference = getBlockReference(input.block_reference);

    let blockNumber: bigint | undefined =
      reference.blockNumber;

    let blockTag: BlockTag | undefined =
      reference.blockTag;

    let blockHash: `0x${string}` | null = null;

    let consistency:
      | "pinned_block"
      | "pending_state_not_pinned" = "pinned_block";

    // Pending does not represent a mined, hash-addressable block.
    if (blockTag === "pending") {
      consistency = "pending_state_not_pinned";
    } else {
      // Resolve the reference once, then pin all state reads to it.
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

    const provenance = {
      block_reference: input.block_reference ?? "latest",
      block_number: blockNumber?.toString() ?? null,
      block_hash: blockHash,
      consistency
    };

    switch (input.operation) {
      case "account_balance": {
        const balance = await client.getBalance({
          address,
          ...blockArgs
        });

        return {
          success: true,
          operation: input.operation,
          chain_id: input.chain_id,
          data: {
            address,
            asset: "native",
            raw_balance: balance.toString(),
            formatted_balance: formatEther(balance),
            unit: "ETH"
          },
          provenance
        };
      }

      case "account_nonce": {
        const nonce = await client.getTransactionCount({
          address,
          ...blockArgs
        });

        return {
          success: true,
          operation: input.operation,
          chain_id: input.chain_id,
          data: {
            address,
            nonce: nonce.toString()
          },
          provenance
        };
      }

      case "account_code": {
        const code = await client.getCode({
          address,
          ...blockArgs
        });

        return {
          success: true,
          operation: input.operation,
          chain_id: input.chain_id,
          data: {
            address,
            code: code ?? "0x",
            code_kind: classifyCode(code)
          },
          provenance
        };
      }

      case "account_overview": {
        const [balance, nonce, code] = await Promise.all([
          client.getBalance({ address, ...blockArgs }),
          client.getTransactionCount({ address, ...blockArgs }),
          client.getCode({ address, ...blockArgs })
        ]);

        return {
          success: true,
          operation: input.operation,
          chain_id: input.chain_id,
          data: {
            address,
            native_balance: {
              raw: balance.toString(),
              formatted: formatEther(balance),
              unit: "ETH"
            },
            transaction_count: nonce.toString(),
            code: code ?? "0x",
            code_kind: classifyCode(code)
          },
          provenance
        };
      }
    }
  } catch (error) {
    throw normalizeReadError(error);
  }
}
