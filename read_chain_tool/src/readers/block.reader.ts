
import type { Hash } from "viem";

import { getPublicClient } from "../clients/viem-client.js";
import type { ReadChainInput } from "../schemas/read-chain.schema.js";

import {
  ReadChainError,
  normalizeReadError
} from "./account.reader.js";

// --------------------------------------------------
// Types
// --------------------------------------------------

type LatestBlockInput = Extract<
  ReadChainInput,
  { operation: "latest_block" }
>;

type BlockDetailsInput = Extract<
  ReadChainInput,
  { operation: "block_details" }
>;

type BlockReference = LatestBlockInput["block_reference"];


// --------------------------------------------------
// Helpers
// --------------------------------------------------

function assertSafeBlockNumber(number: number): bigint {
  if (!Number.isSafeInteger(number) || number < 0) {
    throw new ReadChainError(
      "BLOCK_NOT_FOUND",
      "Block number must be a non-negative safe integer."
    );
  }

  return BigInt(number);
}

async function getBlockByReference(
  client: ReturnType<typeof getPublicClient>,
  reference: BlockReference
) {
  if (reference === undefined) {
    return client.getBlock({ blockTag: "latest" });
  }

  if (typeof reference === "number") {
    return client.getBlock({
      blockNumber: assertSafeBlockNumber(reference)
    });
  }

  if (typeof reference === "string") {
    return client.getBlock({ blockTag: reference });
  }

  return client.getBlock({
    blockHash: reference.block_hash as Hash
  });
}

async function getCanonicality(
  client: ReturnType<typeof getPublicClient>,
  blockNumber: bigint,
  blockHash: Hash
): Promise<boolean> {
  const canonicalBlock = await client.getBlock({
    blockNumber
  });

  return (
    canonicalBlock.hash !== null &&
    canonicalBlock.hash.toLowerCase() === blockHash.toLowerCase()
  );
}

function buildBlockResult(
  block: Awaited<
    ReturnType<ReturnType<typeof getPublicClient>["getBlock"]>
  >,
  canonical: boolean | null
) {
  return {
    block_number: block.number?.toString() ?? null,
    block_hash: block.hash,
    parent_hash: block.parentHash,
    timestamp: block.timestamp.toString(),
    timestamp_iso: new Date(
      Number(block.timestamp) * 1000
    ).toISOString(),
    miner: block.miner,
    gas_limit: block.gasLimit.toString(),
    gas_used: block.gasUsed.toString(),
    base_fee_per_gas:
      block.baseFeePerGas?.toString() ?? null,
    transaction_count: block.transactions.length,
    transactions: block.transactions,
    state_root: block.stateRoot,
    receipts_root: block.receiptsRoot,
    logs_bloom: block.logsBloom,
    difficulty: block.difficulty.toString(),
    total_difficulty:
      block.totalDifficulty?.toString() ?? null,
    extra_data: block.extraData,
    canonical
  };
}

// --------------------------------------------------
// Latest Block Reader
// --------------------------------------------------

export async function readLatestBlock(input: LatestBlockInput) {
  try {
    const client = getPublicClient(input.chain_id);

    const block = await getBlockByReference(
      client,
      input.block_reference
    );

    let canonical: boolean | null = null;

    if (block.number !== null && block.hash !== null) {
  canonical = await getCanonicality(
    client,
    block.number,
    block.hash
  );

  const canonicalityRequired =
    typeof input.block_reference === "object" &&
    input.block_reference !== null &&
    input.block_reference.require_canonical === true;

  if (canonicalityRequired && !canonical) {
    throw new ReadChainError(
      "BLOCK_REORG_DETECTED",
      "The requested block hash is not part of the canonical chain."
    );
  }
}

    return {
      success: true,
      operation: "latest_block",
      chain_id: input.chain_id,
      data: {
        ...buildBlockResult(block, canonical),
        requested_block_reference:
          input.block_reference ?? "latest"
      }
    };
  } catch (error) {
    throw normalizeReadError(error);
  }
}

// --------------------------------------------------
// Block Details Reader
// --------------------------------------------------

export async function readBlockDetails(input: BlockDetailsInput) {
  try {
    const client = getPublicClient(input.chain_id);

    let block;

    if (typeof input.block_identifier === "number") {
      block = await client.getBlock({
        blockNumber: assertSafeBlockNumber(
          input.block_identifier
        )
      });
    } else {
      block = await client.getBlock({
        blockHash: input.block_identifier as Hash
      });
    }

    let canonical: boolean | null = null;

    if (block.number !== null && block.hash !== null) {
      canonical = await getCanonicality(
        client,
        block.number,
        block.hash
      );
    }

    // If the caller supplied a block hash and explicitly
    // requested canonicality, reject a non-canonical block.
    if (
      typeof input.block_identifier === "string" &&
      input.block_reference !== undefined &&
      typeof input.block_reference === "object" &&
      input.block_reference.require_canonical === true &&
      canonical !== true
    ) {
      throw new ReadChainError(
        "BLOCK_REORG_DETECTED",
        "The requested block hash is not part of the canonical chain."
      );
    }

    return {
      success: true,
      operation: "block_details",
      chain_id: input.chain_id,
      data: {
        ...buildBlockResult(block, canonical),
        requested_block_identifier: input.block_identifier
      }
    };
  } catch (error) {
    throw normalizeReadError(error);
  }
}
