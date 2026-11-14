import type { BlockTag, Hash } from "viem";

import { getPublicClient } from "../clients/viem-client.js";
import type { ReadChainInput } from "../schemas/read-chain.schema.js";

import {
  ReadChainError,
  normalizeReadError
} from "./account.reader.js";

// --------------------------------------------------
// Operation types
// --------------------------------------------------

type TransactionDetailsOperation = Extract<
  ReadChainInput,
  { operation: "transaction_details" }
>;

type TransactionReceiptOperation = Extract<
  ReadChainInput,
  { operation: "transaction_receipt" }
>;

type TransactionStatusOperation = Extract<
  ReadChainInput,
  { operation: "transaction_status" }
>;

type TransactionConfirmationsOperation = Extract<
  ReadChainInput,
  { operation: "transaction_confirmations" }
>;

// --------------------------------------------------
// Serialization
// --------------------------------------------------

function serializeResult(value: unknown): unknown {
  if (typeof value === "bigint") {
    return value.toString();
  }

  if (Array.isArray(value)) {
    return value.map(serializeResult);
  }

  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        serializeResult(item)
      ])
    );
  }

  return value;
}

// --------------------------------------------------
// Error inspection
// --------------------------------------------------

function getErrorText(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;

  while (current && !seen.has(current)) {
    seen.add(current);

    if (current instanceof Error) {
      parts.push(current.name, current.message);
      current = (current as Error & { cause?: unknown }).cause;
      continue;
    }

    if (typeof current === "object") {
      const item = current as Record<string, unknown>;

      for (const key of ["name", "message", "shortMessage", "details"]) {
        if (typeof item[key] === "string") {
          parts.push(item[key] as string);
        }
      }

      current = item.cause;
      continue;
    }

    if (typeof current === "string") {
      parts.push(current);
    }

    break;
  }

  return parts.join(" ").toLowerCase();
}

function isTransactionNotFound(error: unknown): boolean {
  const message = getErrorText(error);

  return (
    message.includes("transactionnotfound") ||
    message.includes("transaction not found") ||
    message.includes("could not be found")
  );
}

function isReceiptNotFound(error: unknown): boolean {
  const message = getErrorText(error);

  return (
    message.includes("transactionreceiptnotfound") ||
    message.includes("transaction receipt not found") ||
    message.includes("receipt not found")
  );
}

// --------------------------------------------------
// A. Transaction details
// --------------------------------------------------

export async function readTransactionDetails(
  input: TransactionDetailsOperation
) {
  try {
    const client = getPublicClient(input.chain_id);

    const transaction = await client.getTransaction({
      hash: input.transaction_hash as Hash
    });

    return {
      success: true,
      operation: input.operation,
      chain_id: input.chain_id,
      data: {
        transaction: serializeResult(transaction)
      }
    };
  } catch (error) {
    throw normalizeReadError(error);
  }
}

// --------------------------------------------------
// B. Transaction receipt
// --------------------------------------------------

export async function readTransactionReceipt(
  input: TransactionReceiptOperation
) {
  try {
    const client = getPublicClient(input.chain_id);

    const receipt = await client.getTransactionReceipt({
      hash: input.transaction_hash as Hash
    });

    return {
      success: true,
      operation: input.operation,
      chain_id: input.chain_id,
      data: {
        transaction_hash: receipt.transactionHash,
        transaction_index: receipt.transactionIndex,
        block_number: receipt.blockNumber?.toString() ?? null,
        block_hash: receipt.blockHash,
        from: receipt.from,
        to: receipt.to,
        contract_address: receipt.contractAddress,
        cumulative_gas_used: receipt.cumulativeGasUsed.toString(),
        gas_used: receipt.gasUsed.toString(),
        effective_gas_price:
          receipt.effectiveGasPrice?.toString() ?? null,
        status: receipt.status,
        logs_count: receipt.logs.length,
        logs: serializeResult(receipt.logs)
      }
    };
  } catch (error) {
    throw normalizeReadError(error);
  }
}

// --------------------------------------------------
// C. Transaction status
// --------------------------------------------------

export async function readTransactionStatus(
  input: TransactionStatusOperation
) {
  const client = getPublicClient(input.chain_id);

  let transaction;

  try {
    transaction = await client.getTransaction({
      hash: input.transaction_hash as Hash
    });
  } catch (error) {
    if (isTransactionNotFound(error)) {
      return {
        success: true,
        operation: input.operation,
        chain_id: input.chain_id,
        data: {
          transaction_hash: input.transaction_hash,
          status: "not_found_or_not_yet_propagated",
          explanation:
            "This RPC did not return the transaction. This does not prove that it is pending or absent from every node."
        }
      };
    }

    throw normalizeReadError(error);
  }

  // A transaction returned without a block is pending
  // from this RPC's perspective.
  if (transaction.blockNumber === null || transaction.blockHash === null) {
    return {
      success: true,
      operation: input.operation,
      chain_id: input.chain_id,
      data: {
        transaction_hash: transaction.hash,
        status: "pending",
        block_number: null,
        block_hash: null,
        explanation:
          "The RPC returned the transaction, but it has not been included in a block according to this RPC."
      }
    };
  }

  let receipt;

  try {
    receipt = await client.getTransactionReceipt({
      hash: input.transaction_hash as Hash
    });
  } catch (error) {
    if (isReceiptNotFound(error)) {
      return {
        success: true,
        operation: input.operation,
        chain_id: input.chain_id,
        data: {
          transaction_hash: transaction.hash,
          status: "mined_receipt_unavailable",
          block_number: transaction.blockNumber.toString(),
          block_hash: transaction.blockHash,
          explanation:
            "The transaction is mined according to the transaction lookup, but this RPC did not return its receipt. Its execution outcome is unknown."
        }
      };
    }

    throw normalizeReadError(error);
  }

  // Ensure the transaction and receipt refer to the same inclusion.
  if (
    receipt.blockHash.toLowerCase() !== transaction.blockHash.toLowerCase() ||
    receipt.blockNumber !== transaction.blockNumber
  ) {
    throw new ReadChainError(
      "BLOCK_REORG_DETECTED",
      "Transaction and receipt refer to different block inclusions."
    );
  }

  const status =
    receipt.status === "success"
      ? "success"
      : receipt.status === "reverted"
        ? "failed"
        : "unknown";

  return {
    success: true,
    operation: input.operation,
    chain_id: input.chain_id,
    data: {
      transaction_hash: transaction.hash,
      status,
      receipt_status: receipt.status,
      block_number: receipt.blockNumber.toString(),
      block_hash: receipt.blockHash,
      gas_used: receipt.gasUsed.toString()
    }
  };
}

// --------------------------------------------------
// D. Transaction confirmations
// --------------------------------------------------

export async function readTransactionConfirmations(
  input: TransactionConfirmationsOperation
) {
  try {
    const client = getPublicClient(input.chain_id);

    const transaction = await client.getTransaction({
      hash: input.transaction_hash as Hash
    });

    if (transaction.blockNumber === null || transaction.blockHash === null) {
      return {
        success: true,
        operation: input.operation,
        chain_id: input.chain_id,
        data: {
          transaction_hash: transaction.hash,
          status: "pending",
          confirmations: null,
          transaction_block_number: null,
          head_block_number: null
        }
      };
    }
    const inclusionBlock = await client.getBlock({
  blockNumber: transaction.blockNumber
});

if (
  inclusionBlock.hash === null ||
  inclusionBlock.hash.toLowerCase() !==
    transaction.blockHash.toLowerCase()
) {
  throw new ReadChainError(
    "BLOCK_REORG_DETECTED",
    "The transaction's reported inclusion block is not the canonical block at that height."
  );
}
    const reference = input.block_reference ?? "latest";

    let headBlock;

    if (typeof reference === "number") {
      headBlock = await client.getBlock({
        blockNumber: BigInt(reference)
      });
    } else if (typeof reference === "object") {
      headBlock = await client.getBlock({
        blockHash: reference.block_hash as Hash
      });

      if (reference.require_canonical && headBlock.number !== null) {
        const canonicalBlock = await client.getBlock({
          blockNumber: headBlock.number
        });

        if (
  canonicalBlock.hash === null ||
  headBlock.hash === null ||
  canonicalBlock.hash.toLowerCase() !==
    headBlock.hash.toLowerCase()
) {
          throw new ReadChainError(
            "BLOCK_REORG_DETECTED",
            "The requested block hash is not the canonical block at its height."
          );
        }
      }
    } else {
      headBlock = await client.getBlock({
        blockTag: reference as BlockTag
      });
    }

    if (headBlock.number === null || headBlock.hash === null) {
      throw new ReadChainError(
        "BLOCK_NOT_FOUND",
        "The selected head block does not have a usable block number and hash."
      );
    }

    if (headBlock.number < transaction.blockNumber) {
      throw new ReadChainError(
        "BLOCK_REORG_DETECTED",
        "The selected head block is earlier than the transaction's inclusion block."
      );
    }

    const confirmations =
      headBlock.number - transaction.blockNumber + 1n;

    return {
      success: true,
      operation: input.operation,
      chain_id: input.chain_id,
      data: {
        transaction_hash: transaction.hash,
        status: "mined",
        transaction_block_number: transaction.blockNumber.toString(),
        transaction_block_hash: transaction.blockHash,
        head_block_number: headBlock.number.toString(),
        head_block_hash: headBlock.hash,
        confirmations: confirmations.toString(),
        block_reference: reference
      }
    };
  } catch (error) {
    throw normalizeReadError(error);
  }
}