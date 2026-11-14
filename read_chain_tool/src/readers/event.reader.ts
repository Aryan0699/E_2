
import type { Hash } from "viem";

import { getPublicClient } from "../clients/viem-client.js";
import type { ReadChainInput } from "../schemas/read-chain.schema.js";

import {
  ReadChainError,
  normalizeReadError,
  validateAddress
} from "./account.reader.js";

import { verifyBlockHashAfterRead } from "./provenance.js";

// --------------------------------------------------
// Types
// --------------------------------------------------

type EventLogsInput = Extract<
  ReadChainInput,
  { operation: "event_logs" }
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
      Object.entries(value).map(([key, val]) => [
        key,
        serializeResult(val)
      ])
    );
  }

  return value;
}

// --------------------------------------------------
// Event Logs Reader
// --------------------------------------------------

export async function readEventLogs(input: EventLogsInput) {
  try {
    const client = getPublicClient(input.chain_id);

    const contractAddress = validateAddress(
      input.contract_address
    );

    const fromBlock = BigInt(input.from_block);

    // Resolve "latest" once, so the query has a fixed
    // ending block rather than a moving target.
    let toBlock: bigint;

    if (input.to_block === "latest") {
      const latestBlock = await client.getBlock({
        blockTag: "latest"
      });

      toBlock = latestBlock.number;

      if (toBlock === null) {
        throw new ReadChainError(
          "BLOCK_PROVENANCE_UNAVAILABLE",
          "Latest block number is unavailable."
        );
      }
    } else {
      toBlock = BigInt(input.to_block);
    }

    if (toBlock < fromBlock) {
      throw new ReadChainError(
        "BLOCK_NOT_FOUND",
        "to_block must be greater than or equal to from_block."
      );
    }

    // Verify that the ending block exists and capture
    // its hash before querying logs.
    const endingBlock = await client.getBlock({
      blockNumber: toBlock
    });

    if (endingBlock.hash === null) {
      throw new ReadChainError(
        "BLOCK_PROVENANCE_UNAVAILABLE",
        "Could not establish the ending block hash."
      );
    }

    // Empty topics means no topic filtering.
    const topics = input.topics?.length
      ? input.topics as [
          Hash | Hash[] | null,
          ...(Hash | Hash[] | null)[]
        ]
      : undefined;

    const logs = await client.getLogs({
      address: contractAddress,
      fromBlock,
      toBlock,
      ...(topics ? { topics } : {})
    });

    // Verify the canonical block hash for every distinct
    // block represented in the returned logs.
    const logBlockHashes = new Map<bigint, Hash>();

    for (const log of logs) {
      if (log.blockNumber === null || log.blockHash === null) {
        throw new ReadChainError(
          "BLOCK_PROVENANCE_UNAVAILABLE",
          "A returned event log is missing its block number or block hash."
        );
      }

      const existingHash = logBlockHashes.get(log.blockNumber);

      if (
        existingHash &&
        existingHash.toLowerCase() !== log.blockHash.toLowerCase()
      ) {
        throw new ReadChainError(
          "BLOCK_REORG_DETECTED",
          "Logs from the same block number contain inconsistent block hashes."
        );
      }

      logBlockHashes.set(log.blockNumber, log.blockHash);
    }

    for (const [blockNumber, expectedHash] of logBlockHashes) {
      await verifyBlockHashAfterRead(
        client,
        blockNumber,
        expectedHash
      );
    }

    // Verify that the query's ending block remained canonical.
    await verifyBlockHashAfterRead(
      client,
      toBlock,
      endingBlock.hash
    );

    return {
      success: true,
      operation: "event_logs",
      chain_id: input.chain_id,
      data: {
        contract_address: contractAddress,
        from_block: fromBlock.toString(),
        to_block: toBlock.toString(),
        requested_to_block: input.to_block,
        logs_count: logs.length,
        logs: serializeResult(logs),
        provenance: {
          ending_block_number: toBlock.toString(),
          ending_block_hash: endingBlock.hash,
          canonical_hashes_verified: true
        }
      }
    };
  } catch (error) {
    throw normalizeReadError(error);
  }
}
