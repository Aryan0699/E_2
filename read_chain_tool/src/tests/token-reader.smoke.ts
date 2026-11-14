import assert from "node:assert/strict";

import { getPublicClient } from "../clients/viem-client.js";

import {
  readTokenMetadata,
  readTokenBalance,
  readTokenAllowance,
  readTokenTotalSupply
} from "../readers/token.reader.js";

const CHAIN_ID = 11155111;

// Sepolia WETH contract used in the previous reader tests.
const WETH = "0xfff9976782d46cc05630d1f6ebab18b2324d6b14";

const WALLET = "0x0000000000000000000000000000000000000001";
const OWNER = "0x0000000000000000000000000000000000000001";
const SPENDER = "0x0000000000000000000000000000000000000002";

function logResult(label: string, result: unknown) {
  console.log(`\n--- ${label} ---`);
  console.log(JSON.stringify(result, null, 2));
}

async function expectFailure(
  label: string,
  action: () => Promise<unknown>,
  expectedCode: string
) {
  try {
    await action();
    assert.fail(`${label}: expected operation to fail.`);
  } catch (error) {
    const code = (error as { code?: string }).code;

    assert.equal(
      code,
      expectedCode,
      `${label}: unexpected error code`
    );

    console.log(`PASS: ${label} (${code})`);
  }
}

async function main() {
  console.log("Testing Sepolia token reader...");

  // --------------------------------------------------
  // 1. Token metadata
  // --------------------------------------------------

  const metadata = await readTokenMetadata({
    chain_id: CHAIN_ID,
    operation: "token_metadata",
    token_address: WETH
  });

  logResult("TOKEN METADATA", metadata);

  assert.equal(metadata.success, true);
  assert.equal(metadata.data.name, "Wrapped Ether");
  assert.equal(metadata.data.symbol, "WETH");
  assert.equal(metadata.data.decimals, 18);
  assert.equal(metadata.provenance.consistency, "pinned_block");
  assert.equal(
    metadata.provenance.block_hash_verified_after_read,
    true
  );

  console.log("PASS: TOKEN METADATA");

  // --------------------------------------------------
  // 2. ERC-20 token balance
  // --------------------------------------------------

  const tokenBalance = await readTokenBalance({
    chain_id: CHAIN_ID,
    operation: "token_balance",
    token_address: WETH,
    wallet_address: WALLET
  });

  logResult("ERC20 TOKEN BALANCE", tokenBalance);

  assert.equal(tokenBalance.success, true);
  assert.equal(tokenBalance.data.asset_type, "erc20");
  assert.equal(
  tokenBalance.data.token_address?.toLowerCase(),
  WETH.toLowerCase()
) ;
  assert.equal(tokenBalance.data.wallet_address.toLowerCase(), WALLET.toLowerCase());
  assert.match(tokenBalance.data.raw_balance, /^[0-9]+$/);
  assert.equal(typeof tokenBalance.data.formatted_balance, "string");
  assert.equal(tokenBalance.data.decimals, 18);
  assert.equal(
    tokenBalance.provenance.block_hash_verified_after_read,
    true
  );

  console.log("PASS: ERC20 TOKEN BALANCE");

  // --------------------------------------------------
  // 3. Native ETH balance
  // --------------------------------------------------

  const nativeBalance = await readTokenBalance({
    chain_id: CHAIN_ID,
    operation: "token_balance",
    wallet_address: WALLET
  });

  logResult("NATIVE ETH BALANCE", nativeBalance);

  assert.equal(nativeBalance.success, true);
  assert.equal(nativeBalance.data.asset_type, "native");
  assert.equal(nativeBalance.data.asset, "ETH");
  assert.match(nativeBalance.data.raw_balance, /^[0-9]+$/);
  assert.equal(typeof nativeBalance.data.formatted_balance, "string");
  assert.equal(nativeBalance.data.decimals, 18);
  assert.equal(
    nativeBalance.provenance.block_hash_verified_after_read,
    true
  );

  console.log("PASS: NATIVE ETH BALANCE");

  // --------------------------------------------------
  // 4. Token allowance
  // --------------------------------------------------

  const allowance = await readTokenAllowance({
    chain_id: CHAIN_ID,
    operation: "token_allowance",
    token_address: WETH,
    owner: OWNER,
    spender: SPENDER
  });

  logResult("TOKEN ALLOWANCE", allowance);

  assert.equal(allowance.success, true);
  assert.equal(allowance.data.token_address.toLowerCase(), WETH.toLowerCase());
  assert.equal(allowance.data.owner.toLowerCase(), OWNER.toLowerCase());
  assert.equal(allowance.data.spender.toLowerCase(), SPENDER.toLowerCase());
  assert.match(allowance.data.raw_allowance, /^[0-9]+$/);
  assert.equal(typeof allowance.data.formatted_allowance, "string");
  assert.equal(allowance.data.decimals, 18);
  assert.equal(
    allowance.provenance.block_hash_verified_after_read,
    true
  );

  console.log("PASS: TOKEN ALLOWANCE");

  // --------------------------------------------------
  // 5. Total supply
  // --------------------------------------------------

  const totalSupply = await readTokenTotalSupply({
    chain_id: CHAIN_ID,
    operation: "token_total_supply",
    token_address: WETH
  });

  logResult("TOKEN TOTAL SUPPLY", totalSupply);

  assert.equal(totalSupply.success, true);
  assert.equal(totalSupply.data.token_address.toLowerCase(), WETH.toLowerCase());
  assert.match(totalSupply.data.raw_total_supply, /^[0-9]+$/);
  assert.equal(typeof totalSupply.data.formatted_total_supply, "string");
  assert.equal(totalSupply.data.decimals, 18);
  assert.equal(
    totalSupply.provenance.block_hash_verified_after_read,
    true
  );

  console.log("PASS: TOKEN TOTAL SUPPLY");

  // --------------------------------------------------
  // 6. Explicit block read
  // --------------------------------------------------

  const client = getPublicClient(CHAIN_ID);
  const latestBlock = await client.getBlock();

  assert.notEqual(latestBlock.number, null);

  const explicitBlock = await readTokenMetadata({
    chain_id: CHAIN_ID,
    operation: "token_metadata",
    token_address: WETH,
    block_reference: Number(latestBlock.number)
  });

  logResult("EXPLICIT BLOCK METADATA", explicitBlock);

  assert.equal(
    explicitBlock.provenance.block_number,
    latestBlock.number!.toString()
  );

  assert.equal(
    explicitBlock.provenance.block_hash?.toLowerCase(),
    latestBlock.hash?.toLowerCase()
  );

  assert.equal(
    explicitBlock.provenance.block_hash_verified_after_read,
    true
  );

  console.log("PASS: EXPLICIT BLOCK READ");

  // --------------------------------------------------
  // 7. Pending-state read
  // --------------------------------------------------

  const pendingMetadata = await readTokenMetadata({
    chain_id: CHAIN_ID,
    operation: "token_metadata",
    token_address: WETH,
    block_reference: "pending"
  });

  logResult("PENDING TOKEN METADATA", pendingMetadata);

  assert.equal(
    pendingMetadata.provenance.consistency,
    "pending_state_not_pinned"
  );

  assert.equal(
    pendingMetadata.provenance.block_number,
    null
  );

  assert.equal(
    pendingMetadata.provenance.block_hash,
    null
  );

  assert.equal(
    pendingMetadata.provenance.block_hash_verified_after_read,
    false
  );

  console.log("PASS: PENDING STATE IDENTIFIED");

  // --------------------------------------------------
  // 8. Invalid address
  // --------------------------------------------------

  await expectFailure(
    "Invalid token address",
    () =>
      readTokenMetadata({
        chain_id: CHAIN_ID,
        operation: "token_metadata",
        token_address: "not-an-address"
      }),
    "INVALID_ADDRESS"
  );

  await expectFailure(
    "Invalid wallet address",
    () =>
      readTokenBalance({
        chain_id: CHAIN_ID,
        operation: "token_balance",
        wallet_address: "not-an-address"
      }),
    "INVALID_ADDRESS"
  );

  // --------------------------------------------------
  // 9. Invalid ERC-20 contract behavior
  // --------------------------------------------------

  await expectFailure(
    "Metadata read from address without ERC20 metadata",
    () =>
      readTokenMetadata({
        chain_id: CHAIN_ID,
        operation: "token_metadata",
        token_address: "0x0000000000000000000000000000000000000000"
      }),
    "RPC_READ_FAILED"
  );

  console.log("\n====================================");
  console.log("ALL TOKEN READER TESTS PASSED");
  console.log("====================================");
}

main().catch((error) => {
  console.error("\nTOKEN READER TEST FAILED");
  console.error(error);
  process.exitCode = 1;
});
