
import {
  getAddress,
  parseAbi,
} from "viem";
import { getPublicClient } from "../clients/viem-client.js";

const CHAIN_ID = 11155111;

const CONTRACT = getAddress(
  "0xb2d753723161b9e521b1e55630e88b88f9122125"
);

const TOKEN_ID = 12n;
const OWNER = getAddress(
  "0x325D4Ed4e62111751e72919278ad7AC518a313Fc"
);

const abi = parseAbi([
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function balanceOf(address owner) view returns (uint256)",
  "function tokenURI(uint256 tokenId) view returns (string)",
  "function getApproved(uint256 tokenId) view returns (address)",
  "function isApprovedForAll(address owner, address operator) view returns (bool)",
]);

async function main() {
  const client = getPublicClient(CHAIN_ID);

  console.log("Checking ERC-721 fixture...\n");

  const [
    owner,
    balance,
    uri,
    approved,
  ] = await Promise.all([
    client.readContract({
      address: CONTRACT,
      abi,
      functionName: "ownerOf",
      args: [TOKEN_ID],
    }),
    client.readContract({
      address: CONTRACT,
      abi,
      functionName: "balanceOf",
      args: [OWNER],
    }),
    client.readContract({
      address: CONTRACT,
      abi,
      functionName: "tokenURI",
      args: [TOKEN_ID],
    }),
    client.readContract({
      address: CONTRACT,
      abi,
      functionName: "getApproved",
      args: [TOKEN_ID],
    }),
  ]);

  const operator = getAddress(
    "0x0000000000000000000000000000000000000001"
  );

  const operatorApproved = await client.readContract({
    address: CONTRACT,
    abi,
    functionName: "isApprovedForAll",
    args: [OWNER, operator],
  });

  console.log({
    contract: CONTRACT,
    tokenId: TOKEN_ID.toString(),
    owner,
    balance: balance.toString(),
    tokenURI: uri,
    approvedAddress: approved,
    operator,
    operatorApproved,
  });

  if (owner.toLowerCase() !== OWNER.toLowerCase()) {
    throw new Error("Unexpected owner for test token");
  }

  console.log("\nNFT FIXTURE CHECK PASSED");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
