import assert from "node:assert/strict";

import {
  readNftApproval,
  readNftBalance,
  readNftMetadataUri,
  readNftOperatorApproval,
  readNftOwnerOf,
  readNftTransferHistory,
} from "../readers/nft.reader.js";
import { ReadChainInputSchema } from "../schemas/read-chain.schema.js";

const CHAIN_ID = 11155111;
const CONTRACT = "0xb2d753723161b9e521b1e55630e88b88f9122125";
const TOKEN_ID = "12";
const OWNER = "0x325D4Ed4e62111751e72919278ad7AC518a313Fc";
const OPERATOR = "0x0000000000000000000000000000000000000001";
const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const TOKEN_URI =
  "ipfs://Qma4gpUr5ZasvnW12yJW8PdfYZ4EtF3VNPEgdFBWvBrF42/12";
const HISTORY_FROM_BLOCK = 12133000;

function logSection(title: string, result: unknown) {
  console.log(`\n--- ${title} ---`);
  console.dir(result, { depth: null });
}

async function main() {
  console.log("Running ERC-721 NFT reader smoke tests on Sepolia...");

  // 1. ownerOf(tokenId)
  const ownerResult = await readNftOwnerOf({
    operation: "nft_owner_of",
    chain_id: CHAIN_ID,
    contract_address: CONTRACT,
    token_id: TOKEN_ID,
  });
  logSection("nft_owner_of", ownerResult);
  assert.equal(ownerResult.success, true);
  assert.equal(ownerResult.data.owner.toLowerCase(), OWNER.toLowerCase());
  assert.equal(ownerResult.data.token_id, TOKEN_ID);
  assert.ok(ownerResult.data.provenance.block_number);
  assert.ok(ownerResult.data.provenance.block_hash);
  assert.equal(ownerResult.data.provenance.pending_state_not_pinned, false);

  // 2. ERC-721 balanceOf(owner)
  const balanceResult = await readNftBalance({
    operation: "nft_balance",
    chain_id: CHAIN_ID,
    standard: "erc721",
    contract_address: CONTRACT,
    wallet_address: OWNER,
  });
  logSection("nft_balance (ERC-721)", balanceResult);
  assert.equal(balanceResult.success, true);
  assert.equal(balanceResult.data.balance, "2");
  assert.equal(balanceResult.data.token_id, null);

  // 3. tokenURI(tokenId)
  const metadataResult = await readNftMetadataUri({
    operation: "nft_metadata_uri",
    chain_id: CHAIN_ID,
    standard: "erc721",
    contract_address: CONTRACT,
    token_id: TOKEN_ID,
  });
  logSection("nft_metadata_uri (ERC-721)", metadataResult);
  assert.equal(metadataResult.success, true);
  assert.equal(metadataResult.data.metadata_uri, TOKEN_URI);

  // 4. Transfer history for this token ID.
  const historyResult = await readNftTransferHistory({
    operation: "nft_transfer_history",
    chain_id: CHAIN_ID,
    standard: "erc721",
    contract_address: CONTRACT,
    token_id: TOKEN_ID,
    from_block: HISTORY_FROM_BLOCK,
    to_block: "latest",
  });
  logSection("nft_transfer_history (ERC-721)", historyResult);
  assert.equal(historyResult.success, true);
  assert.equal(historyResult.data.token_id, TOKEN_ID);
  assert.equal(historyResult.data.history_complete, false);
  assert.ok(historyResult.data.to_block);
  assert.ok(historyResult.data.provenance.ending_block_hash);
  assert.equal(
    historyResult.data.history_entries_count,
    historyResult.data.history.length,
  );
  for (const entry of historyResult.data.history) {
    assert.equal(entry.token_id, TOKEN_ID);
    assert.ok(entry.transaction_hash);
    assert.ok(entry.block_hash);
  }

  // 5. ERC-721 getApproved(tokenId)
  const approvalResult = await readNftApproval({
    operation: "nft_approval",
    chain_id: CHAIN_ID,
    contract_address: CONTRACT,
    token_id: TOKEN_ID,
  });
  logSection("nft_approval", approvalResult);
  assert.equal(approvalResult.success, true);
  assert.equal(approvalResult.data.approved.toLowerCase(), ZERO_ADDRESS);
  assert.equal(approvalResult.data.has_approval, false);

  // 6. ERC-721 isApprovedForAll(owner, operator)
  const operatorApprovalResult = await readNftOperatorApproval({
    operation: "nft_operator_approval",
    chain_id: CHAIN_ID,
    standard: "erc721",
    contract_address: CONTRACT,
    owner: OWNER,
    operator: OPERATOR,
  });
  logSection("nft_operator_approval (ERC-721)", operatorApprovalResult);
  assert.equal(operatorApprovalResult.success, true);
  assert.equal(operatorApprovalResult.data.approved, false);

  // 7. Schema validation: valid ERC-721 and invalid ERC-721 balance shape.
  const validSchemaInput = ReadChainInputSchema.safeParse({
    operation: "nft_balance",
    chain_id: CHAIN_ID,
    standard: "erc721",
    contract_address: CONTRACT,
    wallet_address: OWNER,
  });
  assert.equal(validSchemaInput.success, true);

  const invalidSchemaInput = ReadChainInputSchema.safeParse({
    operation: "nft_balance",
    chain_id: CHAIN_ID,
    standard: "erc721",
    contract_address: CONTRACT,
    wallet_address: OWNER,
    token_id: TOKEN_ID,
  });
  assert.equal(invalidSchemaInput.success, false);

  console.log("\nNFT SCHEMA VALIDATION PASSED");
  console.log("ALL ERC-721 NFT READER TESTS PASSED");
}

main().catch((error: unknown) => {
  console.error("NFT READER TESTS FAILED");
  console.error(error);
  process.exitCode = 1;
});
