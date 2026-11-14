
import assert from "node:assert/strict";

import { readNestedMapping } from "../readers/nested-mapping.reader.js";
import { readStorage } from "../readers/storage.reader.js";

const chain_id = 11155111;

const wethAddress =
  "0xfff9976782d46cc05630d1f6ebab18b2324d6b14";

async function testNestedMapping(
  name: string,
  keys: Array<{
    value: string;
    type: "address" | "uint256" | "bytes32" | "bool";
  }>
) {
  console.log(`--- ${name} ---`);

  const result = await readNestedMapping({
    operation: "nested_mapping_read",
    chain_id,
    contract_address: wethAddress,
    mapping_slot: "0",
    keys,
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

  // Verify the final calculated slot through the raw storage reader.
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

  console.log(`PASS: ${name} slot matches raw storage read.\n`);
}

async function main() {
  console.log("Testing Sepolia nested mapping reader...\n");

  // Two mapping levels: address => uint256 => uint256
  await testNestedMapping("TWO-LEVEL MAPPING", [
    {
      value: "0x0000000000000000000000000000000000000001",
      type: "address"
    },
    {
      value: "42",
      type: "uint256"
    }
  ]);

  // Three mapping levels: address => bytes32 => bool => uint256
  await testNestedMapping("THREE-LEVEL MAPPING", [
    {
      value: "0x0000000000000000000000000000000000000001",
      type: "address"
    },
    {
      value: `0x${"22".repeat(32)}`,
      type: "bytes32"
    },
    {
      value: "true",
      type: "bool"
    }
  ]);

  // Pending state.
  const pendingResult = await readNestedMapping({
    operation: "nested_mapping_read",
    chain_id,
    contract_address: wethAddress,
    mapping_slot: "0",
    keys: [
      {
        value: "0x0000000000000000000000000000000000000001",
        type: "address"
      },
      {
        value: "42",
        type: "uint256"
      }
    ],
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

  console.log("PASS: Pending nested mapping read identified.\n");

  // Invalid key.
  try {
    await readNestedMapping({
      operation: "nested_mapping_read",
      chain_id,
      contract_address: wethAddress,
      mapping_slot: "0",
      keys: [
        {
          value: "not-an-address",
          type: "address"
        },
        {
          value: "42",
          type: "uint256"
        }
      ],
      value_type: "uint256"
    });

    assert.fail("Expected invalid nested mapping key to fail.");
  } catch (error) {
    const normalized = error as { code?: string };

    assert.equal(normalized.code, "INVALID_ADDRESS");

    console.log("PASS: Invalid nested mapping key rejected.\n");
  }

  console.log("====================================");
  console.log("ALL NESTED MAPPING TESTS PASSED");
  console.log("====================================");
}

main().catch((error) => {
  console.error("NESTED MAPPING TEST FAILED");
  console.error(error);
  process.exitCode = 1;
});
