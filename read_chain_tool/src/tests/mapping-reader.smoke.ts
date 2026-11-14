
import assert from "node:assert/strict";

import { readMapping } from "../readers/mapping.reader.js";
import { readStorage } from "../readers/storage.reader.js";

const chain_id = 11155111;
const wethAddress = "0xfff9976782d46cc05630d1f6ebab18b2324d6b14";

const tests = [
  {
    name: "address",
    key: "0x0000000000000000000000000000000000000000",
    key_type: "address"
  },
  {
    name: "uint256",
    key: "123",
    key_type: "uint256"
  },
  {
    name: "bytes32",
    key: `0x${"11".repeat(32)}`,
    key_type: "bytes32"
  },
  {
    name: "bool",
    key: "true",
    key_type: "bool"
  }
] as const;

async function main() {
  console.log("Testing Sepolia mapping reader...\n");

  for (const test of tests) {
    console.log(`--- ${test.name.toUpperCase()} KEY ---`);

    const result = await readMapping({
      operation: "mapping_read",
      chain_id,
      contract_address: wethAddress,
      mapping_slot: "0",
      key: test.key,
      key_type: test.key_type,
      value_type: "uint256"
    });

    console.log(JSON.stringify(result, null, 2));

    assert.equal(result.success, true);

    assert.match(
      result.data.derived_storage_slot,
      /^0x[a-fA-F0-9]{64}$/
    );

    assert.match(
      result.data.raw_value,
      /^0x[a-fA-F0-9]{64}$/
    );

    assert.equal(
      result.provenance.block_hash_verified_after_read,
      true
    );

    // Independently read the calculated slot.
    const rawResult = await readStorage({
      operation: "storage_read",
      chain_id,
      contract_address: wethAddress,
      slot: result.data.derived_storage_slot
    });

    assert.equal(
      rawResult.data.value,
      result.data.raw_value
    );

    console.log(`PASS: ${test.name} key encoding and raw slot match.\n`);
  }

  // Pending state.
  const pendingResult = await readMapping({
    operation: "mapping_read",
    chain_id,
    contract_address: wethAddress,
    mapping_slot: "0",
    key: "0x0000000000000000000000000000000000000000",
    key_type: "address",
    value_type: "uint256",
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

  console.log("PASS: Pending mapping read correctly identified.\n");

  // Invalid address key.
  try {
    await readMapping({
      operation: "mapping_read",
      chain_id,
      contract_address: wethAddress,
      mapping_slot: "0",
      key: "not-an-address",
      key_type: "address",
      value_type: "uint256"
    });

    assert.fail("Expected invalid address key to fail.");
  } catch (error) {
    const normalized = error as { code?: string };

    assert.equal(normalized.code, "INVALID_ADDRESS");

    console.log("PASS: Invalid address key rejected.\n");
  }

  // Invalid bool key.
  try {
    await readMapping({
      operation: "mapping_read",
      chain_id,
      contract_address: wethAddress,
      mapping_slot: "0",
      key: "yes",
      key_type: "bool",
      value_type: "uint256"
    });

    assert.fail("Expected invalid bool key to fail.");
  } catch (error) {
    const normalized = error as { code?: string };

    assert.equal(normalized.code, "INVALID_MAPPING_KEY");

    console.log("PASS: Invalid bool key rejected.\n");
  }

  console.log("====================================");
  console.log("ALL MAPPING READ TESTS PASSED");
  console.log("====================================");
}

main().catch((error) => {
  console.error("MAPPING READER TEST FAILED");
  console.error(error);
  process.exitCode = 1;
});
