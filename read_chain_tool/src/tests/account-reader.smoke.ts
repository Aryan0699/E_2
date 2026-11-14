
import assert from "node:assert/strict";

import {
  readAccount,
  ReadChainError
} from "../readers/account.reader.js";

import {
  ReadChainInputSchema,
  type ReadChainInput
} from "../schemas/read-chain.schema.js";

const CHAIN_ID = 11155111;
const ADDRESS = "0x0000000000000000000000000000000000000000";

const HISTORICAL_BLOCK = 12130000;
const UNAVAILABLE_BLOCK = 999999999;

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

async function runRead(
  name: string,
  input: AccountOperation
): Promise<any> {
  console.log(`\n--- ${name} ---`);

  const result = await readAccount(input);

  console.log(JSON.stringify(result, null, 2));

  return result;
}

function verifyPinnedProvenance(
  result: any,
  expectedBlock?: number
): void {
  assert.equal(result.success, true);
  assert.ok(result.provenance, "Provenance must exist");

  assert.ok(
    result.provenance.block_number,
    "Block number must be present"
  );

  assert.match(
    result.provenance.block_hash,
    /^0x[0-9a-fA-F]{64}$/,
    "A valid block hash must be present"
  );

  assert.equal(
    result.provenance.consistency,
    "pinned_block"
  );

  if (expectedBlock !== undefined) {
    assert.equal(
      result.provenance.block_number,
      String(expectedBlock),
      "Read must use the requested block"
    );
  }

  assert.equal(
  result.provenance.block_hash_verified_after_read,
  true
);
}

async function expectReadError(
  name: string,
  input: AccountOperation,
  expectedCode: string
): Promise<ReadChainError> {
  console.log(`\n--- ${name} ---`);

  try {
    await readAccount(input);
  } catch (error) {
    assert.ok(
      error instanceof ReadChainError,
      "Failure must use the normalized ReadChainError type"
    );

    assert.equal(
      error.code,
      expectedCode,
      `Expected error code ${expectedCode}`
    );

    console.log("Normalized error:", {
      name: error.name,
      code: error.code,
      message: error.message,
      original_cause_preserved: error.cause !== undefined
    });

    return error;
  }

  assert.fail(`Expected ${expectedCode}, but the read succeeded.`);
}

let latestBlockNumber: number | undefined;

async function main(): Promise<void> {
  console.log("Testing Sepolia account reader provenance...");

  // TEST 1: Latest state — all four account operations.

  const latestOperations: AccountOperation[] = [
    {
      operation: "account_balance",
      chain_id: CHAIN_ID,
      address: ADDRESS,
      block_reference: "latest"
    },
    {
      operation: "account_nonce",
      chain_id: CHAIN_ID,
      address: ADDRESS,
      block_reference: "latest"
    },
    {
      operation: "account_code",
      chain_id: CHAIN_ID,
      address: ADDRESS,
      block_reference: "latest"
    },
    {
      operation: "account_overview",
      chain_id: CHAIN_ID,
      address: ADDRESS,
      block_reference: "latest"
    }
  ];

  for (const input of latestOperations) {
    const result = await runRead(
      `LATEST: ${input.operation}`,
      input
    );

    verifyPinnedProvenance(result);
    if (latestBlockNumber === undefined) {
  latestBlockNumber = Number(result.provenance.block_number);
}
  }

  console.log("\nPASS: Latest account reads have pinned provenance.");

// TEST 2: Explicit block number.
// Reuse the latest block discovered during this test run.
// This avoids requiring archive-state access for an old block.

assert.ok(
  latestBlockNumber !== undefined,
  "Latest block number must have been captured"
);

const explicitResult = await runRead(
  "EXPLICIT BLOCK NUMBER",
  {
    operation: "account_overview",
    chain_id: CHAIN_ID,
    address: ADDRESS,
    block_reference: latestBlockNumber
  }
);

verifyPinnedProvenance(explicitResult, latestBlockNumber);

console.log("\nPASS: Explicit block number was respected.");

  // TEST 3: Pending state.

  const pendingResult = await runRead(
    "PENDING STATE",
    {
      operation: "account_overview",
      chain_id: CHAIN_ID,
      address: ADDRESS,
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
  assert.equal(
  pendingResult.provenance.block_hash_verified_after_read,
  false
);

  console.log("\nPASS: Pending state is correctly identified.");

  // TEST 4: Historical state.
  // The provider may not retain historical state. If so, the reader
  // must return the stable application error, not fall back to latest.

  try {
    const historicalResult = await runRead(
      "HISTORICAL BLOCK",
      {
        operation: "account_overview",
        chain_id: CHAIN_ID,
        address: ADDRESS,
        block_reference: HISTORICAL_BLOCK
      }
    );

    verifyPinnedProvenance(
      historicalResult,
      HISTORICAL_BLOCK
    );

    console.log("\nPASS: Historical state read succeeded.");
  } catch (error) {
    assert.ok(error instanceof ReadChainError);

    assert.equal(
      error.code,
      "HISTORICAL_STATE_UNAVAILABLE"
    );

    assert.ok(
      error.cause !== undefined,
      "Original provider error must be preserved"
    );

    console.log(
      "\nPASS: Historical-state provider limitation was normalized."
    );

    console.log({
      code: error.code,
      message: error.message,
      original_cause_preserved: true
    });
  }

  // TEST 5: Invalid block-reference input.

  const invalidInput = {
    operation: "account_balance",
    chain_id: CHAIN_ID,
    address: ADDRESS,
    block_reference: -1
  };

  const validation = ReadChainInputSchema.safeParse(
    invalidInput
  );

  assert.equal(
    validation.success,
    false,
    "Negative block numbers must be rejected by the schema"
  );

  console.log("\nPASS: Invalid negative block reference rejected.");

  // TEST 6: Unavailable future block.

  await expectReadError(
    "UNAVAILABLE FUTURE BLOCK",
    {
      operation: "account_balance",
      chain_id: CHAIN_ID,
      address: ADDRESS,
      block_reference: UNAVAILABLE_BLOCK
    },
    "BLOCK_NOT_FOUND"
  );

  console.log("\nPASS: Unavailable block failed with BLOCK_NOT_FOUND.");

  // FINAL RESULT.

  console.log("\n====================================");
  console.log("ALL ACCOUNT PROVENANCE TESTS PASSED");
  console.log("====================================");
}

main().catch((error) => {
  console.error("\nACCOUNT PROVENANCE TEST FAILED");
  console.error(error);
  process.exitCode = 1;
});
