
import assert from "node:assert/strict";

import { readStorage } from "../readers/storage.reader.js";

const chain_id = 11155111;

// Zero address: a useful baseline for an empty storage slot.
const zeroAddress = "0x0000000000000000000000000000000000000000";

// Sepolia WETH contract used in the previous reader tests.
const wethAddress = "0xfff9976782d46cc05630d1f6ebab18b2324d6b14";

const slotZero = `0x${"0".repeat(64)}` as `0x${string}`;

async function main() {
  console.log("Testing Sepolia storage reader...\n");

  // 1. Read storage from an address with no deployed code.
  const emptyResult = await readStorage({
    operation: "storage_read",
    chain_id,
    contract_address: zeroAddress,
    slot: slotZero
  });

  console.log("--- EMPTY ADDRESS STORAGE ---");
  console.log(JSON.stringify(emptyResult, null, 2));

  assert.equal(emptyResult.success, true);
  assert.equal(emptyResult.data.value, slotZero);
  assert.equal(emptyResult.data.value_bytes, 32);
  assert.equal(emptyResult.data.is_zero, true);
  assert.equal(emptyResult.provenance.block_hash_verified_after_read, true);

  console.log("PASS: Empty address returns a zero storage word.\n");

  // 2. Read a raw storage slot from the deployed WETH contract.
  const latestResult = await readStorage({
    operation: "storage_read",
    chain_id,
    contract_address: wethAddress,
    slot: slotZero
  });

  console.log("--- DEPLOYED CONTRACT STORAGE ---");
  console.log(JSON.stringify(latestResult, null, 2));

  assert.equal(latestResult.success, true);
  assert.match(latestResult.data.value, /^0x[a-fA-F0-9]{64}$/);
  assert.equal(latestResult.data.value_bytes, 32);
  assert.equal(latestResult.provenance.block_hash_verified_after_read, true);

  console.log("PASS: Raw storage word retrieved.\n");

  // 3. Repeat the read at the exact block returned above.
  const blockNumber = Number(latestResult.provenance.block_number);

  const explicitResult = await readStorage({
    operation: "storage_read",
    chain_id,
    contract_address: wethAddress,
    slot: slotZero,
    block_reference: blockNumber
  });

  assert.equal(
    explicitResult.data.value,
    latestResult.data.value
  );

  assert.equal(
    explicitResult.provenance.block_hash,
    latestResult.provenance.block_hash
  );

  console.log("PASS: Explicit block read matches the original result.\n");

  // 4. Pending state is not pinned to a mined block.
  const pendingResult = await readStorage({
    operation: "storage_read",
    chain_id,
    contract_address: wethAddress,
    slot: slotZero,
    block_reference: "pending"
  });

  assert.equal(
    pendingResult.provenance.consistency,
    "pending_state_not_pinned"
  );

  assert.equal(pendingResult.provenance.block_number, null);
  assert.equal(pendingResult.provenance.block_hash, null);
  assert.equal(
    pendingResult.provenance.block_hash_verified_after_read,
    false
  );

  console.log("PASS: Pending state correctly identified.\n");

  // 5. An unavailable future block must fail explicitly.
  try {
    await readStorage({
      operation: "storage_read",
      chain_id,
      contract_address: wethAddress,
      slot: slotZero,
      block_reference: 999999999
    });

    assert.fail("Expected unavailable block to fail.");
  } catch (error) {
    const normalized = error as {
      code?: string;
      message?: string;
    };

    assert.equal(normalized.code, "BLOCK_NOT_FOUND");

    console.log("--- UNAVAILABLE FUTURE BLOCK ---");
    console.log({
      code: normalized.code,
      message: normalized.message
    });
  }

  console.log("\n====================================");
  console.log("ALL STORAGE READ TESTS PASSED");
  console.log("====================================");
}

main().catch((error) => {
  console.error("STORAGE READER TEST FAILED");
  console.error(error);
  process.exitCode = 1;
});
