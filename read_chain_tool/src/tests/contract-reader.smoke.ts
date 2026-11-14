
import assert from "node:assert/strict";

import {
  readContractCode
} from "../readers/contract.reader.js";

import {
  ReadChainError
} from "../readers/account.reader.js";

import type {
  ReadChainInput
} from "../schemas/read-chain.schema.js";

const CHAIN_ID = 11155111;

// Zero address: expected to have no bytecode.
const EOA_ADDRESS =
  "0x0000000000000000000000000000000000000000";

// Known deployed Sepolia contract: WETH.
const CONTRACT_ADDRESS =
  "0xfff9976782d46cc05630d1f6ebab18b2324d6b14";

type ContractCodeOperation = Extract<
  ReadChainInput,
  { operation: "contract_code" }
>;

async function runRead(
  name: string,
  input: ContractCodeOperation
): Promise<any> {
  console.log(`\n--- ${name} ---`);

  const result = await readContractCode(input);

  console.log(JSON.stringify(result, null, 2));

  return result;
}

function verifyPinnedProvenance(
  result: any,
  expectedBlock?: number
): void {
  assert.equal(result.success, true);
  assert.ok(result.provenance);

  assert.ok(result.provenance.block_number);

  assert.match(
    result.provenance.block_hash,
    /^0x[0-9a-fA-F]{64}$/
  );

  assert.equal(
    result.provenance.consistency,
    "pinned_block"
  );

  if (expectedBlock !== undefined) {
    assert.equal(
      result.provenance.block_number,
      String(expectedBlock)
    );
  }
}

async function main(): Promise<void> {
  console.log("Testing Sepolia contract-code reader...");

  // TEST 1: Deployed contract at latest block.

  const contractResult = await runRead(
    "DEPLOYED CONTRACT",
    {
      operation: "contract_code",
      chain_id: CHAIN_ID,
      contract_address: CONTRACT_ADDRESS,
      block_reference: "latest"
    }
  );

  verifyPinnedProvenance(contractResult);

  assert.notEqual(
    contractResult.data.bytecode,
    "0x",
    "Deployed contract should have bytecode"
  );

  assert.ok(
    contractResult.data.bytecode.length > 2
  );

  assert.equal(
    contractResult.data.is_empty,
    false
  );

  assert.equal(
    contractResult.data.code_kind,
    "nonempty_code"
  );

  console.log("\nPASS: Deployed contract bytecode retrieved.");

  // TEST 2: EOA at latest block.

  const eoaResult = await runRead(
    "EOA ADDRESS",
    {
      operation: "contract_code",
      chain_id: CHAIN_ID,
      contract_address: EOA_ADDRESS,
      block_reference: "latest"
    }
  );

  verifyPinnedProvenance(eoaResult);

  assert.equal(eoaResult.data.bytecode, "0x");
  assert.equal(eoaResult.data.bytecode_length_bytes, 0);
  assert.equal(eoaResult.data.is_empty, true);
  assert.equal(eoaResult.data.code_kind, "no_code");

  console.log("\nPASS: Empty-code address correctly classified.");

  // TEST 3: Explicit block number.
  // Reuse the block observed in TEST 1.

  const latestBlock = Number(
    contractResult.provenance.block_number
  );

  const explicitResult = await runRead(
    "EXPLICIT BLOCK NUMBER",
    {
      operation: "contract_code",
      chain_id: CHAIN_ID,
      contract_address: CONTRACT_ADDRESS,
      block_reference: latestBlock
    }
  );

  verifyPinnedProvenance(
    explicitResult,
    latestBlock
  );

  assert.equal(
    explicitResult.data.bytecode,
    contractResult.data.bytecode,
    "Bytecode should match when reading the same block"
  );

  console.log("\nPASS: Explicit block reference respected.");

  // TEST 4: Pending state.

  const pendingResult = await runRead(
    "PENDING STATE",
    {
      operation: "contract_code",
      chain_id: CHAIN_ID,
      contract_address: CONTRACT_ADDRESS,
      block_reference: "pending"
    }
  );

  assert.equal(pendingResult.success, true);
  assert.equal(pendingResult.provenance.block_number, null);
  assert.equal(pendingResult.provenance.block_hash, null);

  assert.equal(
    pendingResult.provenance.consistency,
    "pending_state_not_pinned"
  );

  console.log("\nPASS: Pending state correctly identified.");

  // TEST 5: Unavailable future block.

  console.log("\n--- UNAVAILABLE FUTURE BLOCK ---");

  try {
    await readContractCode({
      operation: "contract_code",
      chain_id: CHAIN_ID,
      contract_address: CONTRACT_ADDRESS,
      block_reference: 999999999
    });

    assert.fail("Expected BLOCK_NOT_FOUND");
  } catch (error) {
    assert.ok(error instanceof ReadChainError);

    assert.equal(error.code, "BLOCK_NOT_FOUND");

    assert.ok(
      error.cause !== undefined,
      "Original provider error must be preserved"
    );

    console.log({
      code: error.code,
      message: error.message,
      original_cause_preserved: true
    });
  }

  console.log("\nPASS: Unavailable block normalized.");

  // FINAL RESULT.

  console.log("\n====================================");
  console.log("ALL CONTRACT CODE TESTS PASSED");
  console.log("====================================");
}

main().catch((error) => {
  console.error("\nCONTRACT CODE TEST FAILED");
  console.error(error);
  process.exitCode = 1;
});
