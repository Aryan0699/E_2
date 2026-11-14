
import assert from "node:assert/strict";

import { readEventLogs } from "../readers/event.reader.js";
import { ReadChainInputSchema } from "../schemas/read-chain.schema.js";

const CHAIN_ID = 11155111;

// Sepolia WETH candidate used in earlier reader tests.
const CONTRACT = "0xfff9976782d46cc05630d1f6ebab18b2324d6b14";

// ERC-20 Transfer event signature:
// Transfer(address,address,uint256)
const TRANSFER_TOPIC =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

async function main() {
  console.log("Testing Sepolia event reader...\n");

  const input = {
    chain_id: CHAIN_ID,
    operation: "event_logs" as const,
    contract_address: CONTRACT,
    from_block: 12133000,
    to_block: "latest" as const,
    topics: [TRANSFER_TOPIC]
  };

  const validation = ReadChainInputSchema.safeParse(input);

  assert.equal(validation.success, true);

  const result = await readEventLogs(input);

  assert.equal(result.success, true);
  assert.equal(result.operation, "event_logs");
  assert.equal(result.chain_id, CHAIN_ID);

  assert.equal(
    result.data.contract_address.toLowerCase(),
    CONTRACT.toLowerCase()
  );

  assert.ok(
    BigInt(result.data.to_block) >= BigInt(input.from_block)
  );

  const logs = result.data.logs as Array<Record<string, unknown>>;

assert.equal(
  result.data.logs_count,
  logs.length
);

  assert.equal(
    result.data.provenance.canonical_hashes_verified,
    true
  );

  for (const log of logs) {
    assert.ok(log.blockNumber !== null);
    assert.ok(log.blockHash !== null);
    assert.ok(log.transactionHash !== null);
  }

  console.log("EVENT LOGS PASSED");
  console.log({
    contract: result.data.contract_address,
    from_block: result.data.from_block,
    to_block: result.data.to_block,
    logs_count: result.data.logs_count,
    provenance: result.data.provenance
  });

  // Test invalid contract address.
  const invalidInput = ReadChainInputSchema.safeParse({
    ...input,
    contract_address: "0x1234"
  });

  assert.equal(invalidInput.success, false);

  console.log("\nSCHEMA VALIDATION PASSED");

  // Test invalid block range.
  const invalidRange = ReadChainInputSchema.safeParse({
    ...input,
    from_block: 12134000,
    to_block: 12133000
  });

  assert.equal(invalidRange.success, false);

  console.log("BLOCK RANGE VALIDATION PASSED");

  console.log("\n================================");
  console.log("ALL EVENT READER TESTS PASSED");
  console.log("================================");
}

main().catch((error) => {
  console.error("\nEVENT READER TEST FAILED");
  console.error(error);
  process.exitCode = 1;
});
