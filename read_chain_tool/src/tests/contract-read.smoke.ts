import assert from "node:assert/strict";

import {
  readContractRead
} from "../readers/contract.reader.js";

import {
  ReadChainError
} from "../readers/account.reader.js";

import type {
  ReadChainInput
} from "../schemas/read-chain.schema.js";

const CHAIN_ID = 11155111;

const CONTRACT_ADDRESS =
  "0xfff9976782d46cc05630d1f6ebab18b2324d6b14";

type ContractReadOperation = Extract<
  ReadChainInput,
  { operation: "contract_read" }
>;

// Minimal ABI: only the functions we need to test.
const WETH_READ_ABI: unknown[] = [
  {
    type: "function",
    name: "name",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "", type: "string" }
    ]
  },
  {
    type: "function",
    name: "symbol",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "", type: "string" }
    ]
  },
  {
    type: "function",
    name: "decimals",
    stateMutability: "view",
    inputs: [],
    outputs: [
      { name: "", type: "uint8" }
    ]
  },
  {
    type: "function",
    name: "transfer",
    stateMutability: "nonpayable",
    inputs: [
      { name: "to", type: "address" },
      { name: "amount", type: "uint256" }
    ],
    outputs: [
      { name: "", type: "bool" }
    ]
  }
];

async function runRead(
  name: string,
  input: ContractReadOperation
): Promise<any> {
  console.log(`\n--- ${name} ---`);

  const result = await readContractRead(input);

  console.log(JSON.stringify(result, null, 2));

  return result;
}

function verifyPinnedProvenance(
  result: any,
  expectedBlock?: number
): void {
  assert.equal(result.success, true);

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

async function expectReadError(
  name: string,
  input: ContractReadOperation,
  expectedCode: string
): Promise<void> {
  console.log(`\n--- ${name} ---`);

  try {
    await readContractRead(input);

    assert.fail(`Expected error: ${expectedCode}`);
  } catch (error) {
    assert.ok(
      error instanceof ReadChainError,
      "Expected normalized ReadChainError"
    );

    assert.equal(error.code, expectedCode);

    console.log({
      expected_code: expectedCode,
      actual_code: error.code,
      message: error.message
    });
  }

  console.log(`PASS: ${name}`);
}

async function main(): Promise<void> {
  console.log("Testing Sepolia contract-read reader...");

  // TEST 1: name() -> string

  const nameResult = await runRead(
    "WETH NAME",
    {
      operation: "contract_read",
      chain_id: CHAIN_ID,
      contract_address: CONTRACT_ADDRESS,
      abi: WETH_READ_ABI,
      function_name: "name",
      arguments: [],
      block_reference: "latest"
    }
  );

  verifyPinnedProvenance(nameResult);

  assert.equal(
    typeof nameResult.data.result,
    "string"
  );

  console.log("\nPASS: name() decoded successfully.");

  // TEST 2: symbol() -> string

  const symbolResult = await runRead(
    "WETH SYMBOL",
    {
      operation: "contract_read",
      chain_id: CHAIN_ID,
      contract_address: CONTRACT_ADDRESS,
      abi: WETH_READ_ABI,
      function_name: "symbol",
      arguments: [],
      block_reference: "latest"
    }
  );

  verifyPinnedProvenance(symbolResult);

  assert.equal(
    typeof symbolResult.data.result,
    "string"
  );

  console.log("\nPASS: symbol() decoded successfully.");

  // TEST 3: decimals() -> uint8
  // Bigint must be serialized as a decimal string.

  const decimalsResult = await runRead(
    "WETH DECIMALS",
    {
      operation: "contract_read",
      chain_id: CHAIN_ID,
      contract_address: CONTRACT_ADDRESS,
      abi: WETH_READ_ABI,
      function_name: "decimals",
      arguments: [],
      block_reference: "latest"
    }
  );

  verifyPinnedProvenance(decimalsResult);

  assert.equal(
    decimalsResult.data.result,
    "18"
  );

  console.log("\nPASS: decimals() decoded and serialized correctly.");

  // TEST 4: Explicit block number.
  // Reuse the block from TEST 1.

  const latestBlock = Number(
    nameResult.provenance.block_number
  );

  const explicitResult = await runRead(
    "EXPLICIT BLOCK NUMBER",
    {
      operation: "contract_read",
      chain_id: CHAIN_ID,
      contract_address: CONTRACT_ADDRESS,
      abi: WETH_READ_ABI,
      function_name: "name",
      arguments: [],
      block_reference: latestBlock
    }
  );

  verifyPinnedProvenance(
    explicitResult,
    latestBlock
  );

  assert.equal(
    explicitResult.data.result,
    nameResult.data.result
  );

  assert.equal(
    explicitResult.provenance.block_hash,
    nameResult.provenance.block_hash
  );

  console.log("\nPASS: Explicit block read verified.");

  // TEST 5: Pending state.

  const pendingResult = await runRead(
    "PENDING STATE",
    {
      operation: "contract_read",
      chain_id: CHAIN_ID,
      contract_address: CONTRACT_ADDRESS,
      abi: WETH_READ_ABI,
      function_name: "name",
      arguments: [],
      block_reference: "pending"
    }
  );

  assert.equal(pendingResult.success, true);

  assert.equal(
    pendingResult.provenance.block_number,
    null
  );

  assert.equal(
    pendingResult.provenance.block_hash,
    null
  );

  assert.equal(
    pendingResult.provenance.consistency,
    "pending_state_not_pinned"
  );

  console.log("\nPASS: Pending state correctly identified.");

  // TEST 6: Function does not exist in supplied ABI.

  await expectReadError(
    "MISSING FUNCTION",
    {
      operation: "contract_read",
      chain_id: CHAIN_ID,
      contract_address: CONTRACT_ADDRESS,
      abi: WETH_READ_ABI,
      function_name: "doesNotExist",
      arguments: []
    },
    "FUNCTION_NOT_FOUND"
  );

  // TEST 7: State-changing function rejected.

  await expectReadError(
    "NON-VIEW FUNCTION",
    {
      operation: "contract_read",
      chain_id: CHAIN_ID,
      contract_address: CONTRACT_ADDRESS,
      abi: WETH_READ_ABI,
      function_name: "transfer",
      arguments: [
        "0x0000000000000000000000000000000000000001",
        100n
      ]
    },
    "FUNCTION_NOT_READ_ONLY"
  );

  // TEST 8: Incorrect argument count.

  await expectReadError(
    "INCORRECT ARGUMENT COUNT",
    {
      operation: "contract_read",
      chain_id: CHAIN_ID,
      contract_address: CONTRACT_ADDRESS,
      abi: WETH_READ_ABI,
      function_name: "decimals",
      arguments: [1]
    },
    "ABI_ENCODING_FAILED"
  );

  // TEST 9: Ambiguous overload.
  // Both uint256 and int256 accept the supplied argument.
  // The reader must refuse to guess.

  const OVERLOADED_ABI: unknown[] = [
    {
      type: "function",
      name: "example",
      stateMutability: "view",
      inputs: [
        { name: "value", type: "uint256" }
      ],
      outputs: [
        { name: "", type: "uint256" }
      ]
    },
    {
      type: "function",
      name: "example",
      stateMutability: "view",
      inputs: [
        { name: "value", type: "int256" }
      ],
      outputs: [
        { name: "", type: "int256" }
      ]
    }
  ];

  await expectReadError(
    "AMBIGUOUS OVERLOAD",
    {
      operation: "contract_read",
      chain_id: CHAIN_ID,
      contract_address: CONTRACT_ADDRESS,
      abi: OVERLOADED_ABI,
      function_name: "example",
      arguments: [1n]
    },
    "AMBIGUOUS_FUNCTION"
  );

  console.log("\n====================================");
  console.log("ALL CONTRACT READ TESTS PASSED");
  console.log("====================================");
}

main().catch((error) => {
  console.error("\nCONTRACT READ TEST FAILED");
  console.error(error);
  process.exitCode = 1;
});