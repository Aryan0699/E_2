import assert from "node:assert/strict";
import type { Hash } from "viem";

import { getPublicClient } from "../clients/viem-client.js";
import { ReadChainInputSchema } from "../schemas/read-chain.schema.js";

import {
  readTransactionDetails,
  readTransactionReceipt,
  readTransactionStatus,
  readTransactionConfirmations
} from "../readers/transaction.reader.js";

const CHAIN_ID = 11155111;

async function findRecentTransaction(): Promise<Hash> {
  const client = getPublicClient(CHAIN_ID);

  const latest = await client.getBlock({
    blockTag: "latest",
    includeTransactions: false
  });

  assert.notEqual(latest.number, null, "Latest block has no number");

  // Search up to 30 recent blocks for a transaction.
  for (let i = 0n; i < 30n; i++) {
    const blockNumber = latest.number! - i;

    if (blockNumber < 0n) break;

    const block = await client.getBlock({
      blockNumber,
      includeTransactions: false
    });

    const transactionHash = block.transactions[0];

    if (transactionHash) {
      return transactionHash as Hash;
    }
  }

  throw new Error("No transaction found in the 30 most recent blocks.");
}

async function main() {
  console.log("Testing Sepolia transaction readers...\n");

  const transactionHash = await findRecentTransaction();

  console.log("Discovered transaction:", transactionHash);

  // A. Transaction details
  const details = await readTransactionDetails({
    chain_id: CHAIN_ID,
    operation: "transaction_details",
    transaction_hash: transactionHash
  });

  assert.equal(details.success, true);

  const transaction = details.data.transaction as Record<string, unknown>;

  assert.equal(
    String(transaction.hash).toLowerCase(),
    transactionHash.toLowerCase()
  );

  assert.notEqual(transaction.blockNumber, null);
  assert.notEqual(transaction.blockHash, null);

  console.log("\nTRANSACTION DETAILS PASSED");
  console.log({
    hash: transaction.hash,
    block_number: transaction.blockNumber,
    from: transaction.from,
    to: transaction.to,
    value: transaction.value
  });

  // B. Transaction receipt
  const receipt = await readTransactionReceipt({
    chain_id: CHAIN_ID,
    operation: "transaction_receipt",
    transaction_hash: transactionHash
  });

  assert.equal(receipt.success, true);

  assert.equal(
    receipt.data.transaction_hash.toLowerCase(),
    transactionHash.toLowerCase()
  );

  assert.equal(
    receipt.data.block_hash.toLowerCase(),
    String(transaction.blockHash).toLowerCase()
  );

  assert.equal(
    receipt.data.block_number,
    String(transaction.blockNumber)
  );

  assert.ok(BigInt(receipt.data.gas_used) >= 0n);

  console.log("\nTRANSACTION RECEIPT PASSED");
  console.log({
    block_number: receipt.data.block_number,
    status: receipt.data.status,
    gas_used: receipt.data.gas_used,
    logs_count: receipt.data.logs_count
  });

  // C. Transaction status
  const status = await readTransactionStatus({
    chain_id: CHAIN_ID,
    operation: "transaction_status",
    transaction_hash: transactionHash
  });

  assert.equal(status.success, true);

  const expectedStatus =
    receipt.data.status === "success" ? "success" : "failed";

  assert.equal(status.data.status, expectedStatus);
  const statusBlockHash = status.data.block_hash;

assert.ok(
  statusBlockHash,
  "Successful transaction status must contain a block hash"
);

assert.equal(
  statusBlockHash.toLowerCase(),
  receipt.data.block_hash.toLowerCase()
);

  console.log("\nTRANSACTION STATUS PASSED");
  console.log(status.data);

  // D. Confirmations at the transaction's own block.
  // Expected result: exactly one confirmation.
  const confirmations = await readTransactionConfirmations({
    chain_id: CHAIN_ID,
    operation: "transaction_confirmations",
    transaction_hash: transactionHash,
    block_reference: Number(receipt.data.block_number)
  });

  assert.equal(confirmations.success, true);
  assert.equal(confirmations.data.status, "mined");
  assert.equal(confirmations.data.confirmations, "1");

  console.log("\nTRANSACTION CONFIRMATIONS PASSED");
  console.log(confirmations.data);

  // E. Invalid transaction hash rejected by input schema.
  const invalidHash = ReadChainInputSchema.safeParse({
    chain_id: CHAIN_ID,
    operation: "transaction_details",
    transaction_hash: "0x1234"
  });

  assert.equal(invalidHash.success, false);

  console.log("\nSCHEMA VALIDATION PASSED");

  console.log("\n====================================");
  console.log("ALL TRANSACTION READER TESTS PASSED");
  console.log("====================================");
}

main().catch((error) => {
  console.error("\nTRANSACTION READER TEST FAILED");
  console.error(error);
  process.exitCode = 1;
});
