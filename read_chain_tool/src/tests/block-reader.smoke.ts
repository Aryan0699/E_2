
import assert from "node:assert/strict";

import { getPublicClient } from "../clients/viem-client.js";
import { ReadChainInputSchema } from "../schemas/read-chain.schema.js";

import {
  readLatestBlock,
  readBlockDetails
} from "../readers/block.reader.js";

const CHAIN_ID = 11155111;

async function main() {
  console.log("Testing Sepolia block reader...\n");

  // ---------------------------------------------
  // Test 1: Latest block
  // ---------------------------------------------

  const latest = await readLatestBlock({
    chain_id: CHAIN_ID,
    operation: "latest_block"
  });

  assert.equal(latest.success, true);
  assert.equal(latest.operation, "latest_block");

  assert.ok(latest.data.block_number !== null);
  assert.ok(latest.data.block_hash !== null);
  assert.ok(latest.data.parent_hash !== null);
  assert.ok(latest.data.timestamp !== null);
  assert.ok(latest.data.timestamp_iso.length > 0);

  assert.ok(
    BigInt(latest.data.gas_used) <= BigInt(latest.data.gas_limit)
  );

  assert.equal(latest.data.canonical, true);

  console.log("LATEST BLOCK PASSED");
  console.log({
    number: latest.data.block_number,
    hash: latest.data.block_hash,
    timestamp: latest.data.timestamp_iso,
    transactions: latest.data.transaction_count,
    gas_used: latest.data.gas_used,
    gas_limit: latest.data.gas_limit,
    base_fee_per_gas: latest.data.base_fee_per_gas,
    canonical: latest.data.canonical
  });

  // ---------------------------------------------
  // Test 2: Block details by number
  // ---------------------------------------------

  const blockNumber = Number(latest.data.block_number);

  assert.ok(Number.isSafeInteger(blockNumber));

  const byNumber = await readBlockDetails({
    chain_id: CHAIN_ID,
    operation: "block_details",
    block_identifier: blockNumber
  });

  assert.equal(byNumber.success, true);
  assert.ok(byNumber.data.block_hash, "Block hash by number should exist");
  const byNumberHash = byNumber.data.block_hash;

  assert.equal(
    byNumberHash.toLowerCase(),
    latest.data.block_hash.toLowerCase()
  );
  

  assert.equal(
    byNumber.data.block_number,
    latest.data.block_number
  );

  assert.equal(byNumber.data.canonical, true);

  console.log("\nBLOCK DETAILS BY NUMBER PASSED");

  // ---------------------------------------------
  // Test 3: Block details by hash
  // ---------------------------------------------

  const byHash = await readBlockDetails({
    chain_id: CHAIN_ID,
    operation: "block_details",
    block_identifier: latest.data.block_hash
  });

  assert.equal(byHash.success, true);

  assert.equal(
    byNumberHash.toLowerCase(),
    latest.data.block_hash.toLowerCase()
  );

  assert.equal(
    byHash.data.block_number,
    latest.data.block_number
  );

  assert.equal(byHash.data.canonical, true);

  console.log("\nBLOCK DETAILS BY HASH PASSED");

  // ---------------------------------------------
  // Test 4: Schema validation
  // ---------------------------------------------

  const validInput = ReadChainInputSchema.safeParse({
    chain_id: CHAIN_ID,
    operation: "block_details",
    block_identifier: latest.data.block_hash
  });

  assert.equal(validInput.success, true);

  const invalidInput = ReadChainInputSchema.safeParse({
    chain_id: CHAIN_ID,
    operation: "block_details",
    block_identifier: "0x1234"
  });

  assert.equal(invalidInput.success, false);

  console.log("\nSCHEMA VALIDATION PASSED");

  // ---------------------------------------------
  // Test 5: Cross-check against Viem directly
  // ---------------------------------------------

  const client = getPublicClient(CHAIN_ID);

  const directBlock = await client.getBlock({
    blockNumber: BigInt(blockNumber)
  });

  assert.equal(
    directBlock.hash?.toLowerCase(),
    byNumberHash.toLowerCase()
  );

  assert.equal(
    directBlock.transactions.length,
    byNumber.data.transaction_count
  );

  console.log("\nDIRECT VIEM CROSS-CHECK PASSED");

  console.log("\n================================");
  console.log("ALL BLOCK READER TESTS PASSED");
  console.log("================================");
}

main().catch((error) => {
  console.error("\nBLOCK READER TEST FAILED");
  console.error(error);
  process.exitCode = 1;
});
