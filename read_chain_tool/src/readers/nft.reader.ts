
import {
  decodeEventLog,
  getAddress,
  parseAbi,
  type Hash,
  type Log,
} from "viem";

import { getPublicClient } from "../clients/viem-client.js";
import type { ReadChainInput } from "../schemas/read-chain.schema.js";
import {
  ReadChainError,
  normalizeReadError,
  validateAddress,
} from "./account.reader.js";
import { verifyBlockHashAfterRead } from "./provenance.js";

// --------------------------------------------------
// Input types
// --------------------------------------------------

type NftOwnerOfInput = Extract<ReadChainInput, { operation: "nft_owner_of" }>;
type NftBalanceInput = Extract<ReadChainInput, { operation: "nft_balance" }>;
type NftMetadataUriInput = Extract<ReadChainInput, { operation: "nft_metadata_uri" }>;
type NftTransferHistoryInput = Extract<ReadChainInput, { operation: "nft_transfer_history" }>;
type NftApprovalInput = Extract<ReadChainInput, { operation: "nft_approval" }>;
type NftOperatorApprovalInput = Extract<ReadChainInput, { operation: "nft_operator_approval" }>;

// --------------------------------------------------
// ABIs
// --------------------------------------------------

const ERC721_ABI = parseAbi([
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function balanceOf(address owner) view returns (uint256)",
  "function tokenURI(uint256 tokenId) view returns (string)",
  "function getApproved(uint256 tokenId) view returns (address)",
  "function isApprovedForAll(address owner, address operator) view returns (bool)",
  "event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)",
]);

const ERC1155_ABI = parseAbi([
  "function balanceOf(address account, uint256 id) view returns (uint256)",
  "function uri(uint256 id) view returns (string)",
  "function isApprovedForAll(address account, address operator) view returns (bool)",
  "event TransferSingle(address indexed operator, address indexed from, address indexed to, uint256 id, uint256 value)",
  "event TransferBatch(address indexed operator, address indexed from, address indexed to, uint256[] ids, uint256[] values)",
]);

const ERC721_TRANSFER_EVENT = ERC721_ABI[5];

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

// --------------------------------------------------
// Common helpers
// --------------------------------------------------

function parseTokenId(value: string): bigint {
  let tokenId: bigint;

  try {
    tokenId = BigInt(value);
  } catch {
    throw new ReadChainError("INVALID_INPUT", `Invalid NFT token ID: ${value}`);
  }

  if (tokenId < 0n || tokenId >= 2n ** 256n) {
    throw new ReadChainError("INVALID_INPUT", "NFT token ID must fit uint256");
  }

  return tokenId;
}

type BlockContext =
  | {
      client: ReturnType<typeof getPublicClient>;
      pending: true;
      blockNumber: null;
      blockHash: null;
      blockArgs: { blockTag: "pending" };
    }
  | {
      client: ReturnType<typeof getPublicClient>;
      pending: false;
      blockNumber: bigint;
      blockHash: Hash;
      blockArgs: { blockNumber: bigint };
    };

async function resolveBlockContext(
  chainId: number,
  blockReference: ReadChainInput["block_reference"],
): Promise<BlockContext> {
  const client = getPublicClient(chainId);

  if (blockReference && typeof blockReference === "object") {
    throw new ReadChainError(
      "BLOCK_HASH_REFERENCE_NOT_SUPPORTED",
      "NFT state reads currently support block numbers and block tags, not block-hash references.",
    );
  }

  // Pending state is intentionally unpinned. Providers may return null
  // block metadata for "pending", so read using the pending tag directly.
  if (blockReference === "pending") {
    return {
      client,
      pending: true,
      blockNumber: null,
      blockHash: null,
      blockArgs: { blockTag: "pending" },
    };
  }

  const block =
    blockReference === undefined
      ? await client.getBlock({ blockTag: "latest" })
      : typeof blockReference === "number"
        ? await client.getBlock({ blockNumber: BigInt(blockReference) })
        : await client.getBlock({ blockTag: blockReference });

  if (block.number === null || block.hash === null) {
    throw new ReadChainError(
      "BLOCK_PROVENANCE_UNAVAILABLE",
      "Could not establish block provenance for NFT read.",
    );
  }

  return {
    client,
    pending: false,
    blockNumber: block.number,
    blockHash: block.hash,
    blockArgs: { blockNumber: block.number },
  };
}

async function verifyContext(context: BlockContext): Promise<void> {
  if (context.pending) return;

  await verifyBlockHashAfterRead(
    context.client,
    context.blockNumber,
    context.blockHash,
  );
}

function buildProvenance(context: BlockContext) {
  return {
    block_number: context.blockNumber?.toString() ?? null,
    block_hash: context.blockHash,
    pending_state_not_pinned: context.pending,
  };
}

// 1. ERC-721 ownerOf
// --------------------------------------------------

export async function readNftOwnerOf(input: NftOwnerOfInput) {
  try {
    validateAddress(input.contract_address);

    const tokenId = parseTokenId(input.token_id);
    const context = await resolveBlockContext(
      input.chain_id,
      input.block_reference,
    );

    const owner = await context.client.readContract({
      address: getAddress(input.contract_address),
      abi: ERC721_ABI,
      functionName: "ownerOf",
      args: [tokenId],
      ...context.blockArgs,
    });

    await verifyContext(context);

    return {
      success: true,
      operation: input.operation,
      chain_id: input.chain_id,
      data: {
        contract_address: getAddress(input.contract_address),
        token_id: tokenId.toString(),
        owner,
        provenance: buildProvenance(context),
      },
    };
  } catch (error) {
    throw normalizeReadError(error);
  }
}

// --------------------------------------------------
// 2. NFT balance
// --------------------------------------------------

export async function readNftBalance(input: NftBalanceInput) {
  try {
    validateAddress(input.contract_address);
    validateAddress(input.wallet_address);

    const context = await resolveBlockContext(
      input.chain_id,
      input.block_reference,
    );

    const balance = input.standard === "erc721"
      ? await context.client.readContract({
          address: getAddress(input.contract_address),
          abi: ERC721_ABI,
          functionName: "balanceOf",
          args: [getAddress(input.wallet_address)],
          ...context.blockArgs,
        })
      : await context.client.readContract({
          address: getAddress(input.contract_address),
          abi: ERC1155_ABI,
          functionName: "balanceOf",
          args: [
            getAddress(input.wallet_address),
            parseTokenId(input.token_id!),
          ],
          ...context.blockArgs,
        });

    await verifyContext(context);

    return {
      success: true,
      operation: input.operation,
      chain_id: input.chain_id,
      data: {
        standard: input.standard,
        contract_address: getAddress(input.contract_address),
        wallet_address: getAddress(input.wallet_address),
        token_id: input.token_id ?? null,
        balance: balance.toString(),
        provenance: buildProvenance(context),
      },
    };
  } catch (error) {
    throw normalizeReadError(error);
  }
}

// --------------------------------------------------
// 3. NFT metadata URI
// --------------------------------------------------

export async function readNftMetadataUri(input: NftMetadataUriInput) {
  try {
    validateAddress(input.contract_address);

    const tokenId = parseTokenId(input.token_id);
    const context = await resolveBlockContext(
      input.chain_id,
      input.block_reference,
    );

    const uri = input.standard === "erc721"
      ? await context.client.readContract({
          address: getAddress(input.contract_address),
          abi: ERC721_ABI,
          functionName: "tokenURI",
          args: [tokenId],
          ...context.blockArgs,
        })
      : await context.client.readContract({
          address: getAddress(input.contract_address),
          abi: ERC1155_ABI,
          functionName: "uri",
          args: [tokenId],
          ...context.blockArgs,
        });

    await verifyContext(context);

    return {
      success: true,
      operation: input.operation,
      chain_id: input.chain_id,
      data: {
        standard: input.standard,
        contract_address: getAddress(input.contract_address),
        token_id: tokenId.toString(),
        metadata_uri: uri,
        provenance: buildProvenance(context),
      },
    };
  } catch (error) {
    throw normalizeReadError(error);
  }
}

// --------------------------------------------------
// 4. NFT transfer history
// --------------------------------------------------

export async function readNftTransferHistory(input: NftTransferHistoryInput) {
  try {
    validateAddress(input.contract_address);

    if (
      !Number.isSafeInteger(input.from_block) ||
      input.from_block < 0
    ) {
      throw new ReadChainError("INVALID_INPUT", "Invalid from_block");
    }

    const tokenId = parseTokenId(input.token_id);
    const client = getPublicClient(input.chain_id);

    const toBlock = input.to_block === "latest"
      ? (await client.getBlock({ blockTag: "latest" })).number
      : BigInt(input.to_block);

    if (toBlock === null || toBlock < BigInt(input.from_block)) {
      throw new ReadChainError("INVALID_INPUT", "Invalid transfer history range");
    }

    const fromBlock = BigInt(input.from_block);
    const endingBlock = await client.getBlock({ blockNumber: toBlock });

    if (endingBlock.hash === null) {
      throw new ReadChainError(
        "BLOCK_PROVENANCE_UNAVAILABLE",
        "Could not verify ending block hash.",
      );
    }

    const contract = getAddress(input.contract_address);
    const matchingLogs: Log[] = [];

    if (input.standard === "erc721") {
      const logs = await client.getLogs({
        address: contract,
        event: ERC721_TRANSFER_EVENT,
        args: { tokenId },
        fromBlock,
        toBlock,
      });

      matchingLogs.push(...logs);
    } else {
      const singleLogs = await client.getLogs({
        address: contract,
        event: ERC1155_ABI[3],
        fromBlock,
        toBlock,
      });

      const batchLogs = await client.getLogs({
        address: contract,
        event: ERC1155_ABI[4],
        fromBlock,
        toBlock,
      });

      for (const log of singleLogs) {
        const decoded = decodeEventLog({
          abi: ERC1155_ABI,
          data: log.data,
          topics: log.topics,
        });

        if (
          decoded.eventName === "TransferSingle" &&
          decoded.args.id === tokenId
        ) {
          matchingLogs.push(log);
        }
      }

      for (const log of batchLogs) {
        const decoded = decodeEventLog({
          abi: ERC1155_ABI,
          data: log.data,
          topics: log.topics,
        });

        if (decoded.eventName === "TransferBatch") {
          const index = decoded.args.ids.findIndex(id => id === tokenId);

          if (index !== -1) matchingLogs.push(log);
        }
      }
    }

    const history = [];

    for (const log of matchingLogs) {
      if (
        log.blockNumber === null ||
        log.blockHash === null ||
        log.transactionHash === null
      ) {
        throw new ReadChainError(
          "BLOCK_PROVENANCE_UNAVAILABLE",
          "Transfer log is missing block or transaction provenance.",
        );
      }

      const decoded = decodeEventLog({
        abi: input.standard === "erc721" ? ERC721_ABI : ERC1155_ABI,
        data: log.data,
        topics: log.topics,
      });

      if (input.standard === "erc721") {
        if (decoded.eventName !== "Transfer") continue;

        const { from, to } = decoded.args;

        history.push({
          standard: input.standard,
          from,
          to,
          token_id: tokenId.toString(),
          value: "1",
          event: from.toLowerCase() === ZERO_ADDRESS
            ? "mint"
            : to.toLowerCase() === ZERO_ADDRESS
              ? "burn"
              : "transfer",
          block_number: log.blockNumber.toString(),
          block_hash: log.blockHash,
          transaction_hash: log.transactionHash,
          log_index: log.logIndex,
        });
      } else if (decoded.eventName === "TransferSingle") {
        const { from, to, value } = decoded.args;

        history.push({
          standard: input.standard,
          from,
          to,
          token_id: tokenId.toString(),
          value: value.toString(),
          event: from.toLowerCase() === ZERO_ADDRESS
            ? "mint"
            : to.toLowerCase() === ZERO_ADDRESS
              ? "burn"
              : "transfer",
          block_number: log.blockNumber.toString(),
          block_hash: log.blockHash,
          transaction_hash: log.transactionHash,
          log_index: log.logIndex,
        });
      } else if (decoded.eventName === "TransferBatch") {
        const { from, to, ids, values } = decoded.args;

        ids.forEach((id, index) => {
          if (id !== tokenId) return;

          history.push({
            standard: input.standard,
            from,
            to,
            token_id: tokenId.toString(),
            value: values[index].toString(),
            event: from.toLowerCase() === ZERO_ADDRESS
              ? "mint"
              : to.toLowerCase() === ZERO_ADDRESS
                ? "burn"
                : "transfer",
            block_number: log.blockNumber!.toString(),
            block_hash: log.blockHash,
            transaction_hash: log.transactionHash,
            log_index: log.logIndex,
          });
        });
      }
    }

    if (input.wallet_address) {
      validateAddress(input.wallet_address);
      const wallet = input.wallet_address.toLowerCase();

      const filtered = history.filter(
        item =>
          item.from.toLowerCase() === wallet ||
          item.to.toLowerCase() === wallet,
      );

      history.splice(0, history.length, ...filtered);
    }

    const checkedBlocks = new Map<string, Hash>();

    for (const log of matchingLogs) {
      if (log.blockNumber !== null && log.blockHash !== null) {
        checkedBlocks.set(log.blockNumber.toString(), log.blockHash);
      }
    }

    for (const [number, hash] of checkedBlocks) {
      await verifyBlockHashAfterRead(client, BigInt(number), hash);
    }

    await verifyBlockHashAfterRead(client, toBlock, endingBlock.hash);

    return {
      success: true,
      operation: input.operation,
      chain_id: input.chain_id,
      data: {
        standard: input.standard,
        contract_address: contract,
        token_id: tokenId.toString(),
        from_block: fromBlock.toString(),
        to_block: toBlock.toString(),
        wallet_filter: input.wallet_address ?? null,
        history_complete: false,
        completeness_note:
          "History is limited to the requested block range and provider log availability. It is not guaranteed to represent the token's entire lifetime.",
        logs_count: matchingLogs.length,
        history_entries_count: history.length,
        history,
        provenance: {
          ending_block_number: toBlock.toString(),
          ending_block_hash: endingBlock.hash,
          canonical_hashes_verified: true,
        },
      },
    };
  } catch (error) {
    throw normalizeReadError(error);
  }
}

// --------------------------------------------------
// 5. ERC-721 token-specific approval
// --------------------------------------------------

export async function readNftApproval(input: NftApprovalInput) {
  try {
    validateAddress(input.contract_address);

    const tokenId = parseTokenId(input.token_id);
    const context = await resolveBlockContext(
      input.chain_id,
      input.block_reference,
    );

    const approved = await context.client.readContract({
      address: getAddress(input.contract_address),
      abi: ERC721_ABI,
      functionName: "getApproved",
      args: [tokenId],
      ...context.blockArgs,
    });

    await verifyContext(context);

    return {
      success: true,
      operation: input.operation,
      chain_id: input.chain_id,
      data: {
        contract_address: getAddress(input.contract_address),
        token_id: tokenId.toString(),
        approved,
        has_approval: approved.toLowerCase() !== ZERO_ADDRESS,
        provenance: buildProvenance(context),
      },
    };
  } catch (error) {
    throw normalizeReadError(error);
  }
}

// --------------------------------------------------
// 6. Operator-wide approval
// --------------------------------------------------

export async function readNftOperatorApproval(
  input: NftOperatorApprovalInput,
) {
  try {
    validateAddress(input.contract_address);
    validateAddress(input.owner);
    validateAddress(input.operator);

    const context = await resolveBlockContext(
      input.chain_id,
      input.block_reference,
    );

    const approved = input.standard === "erc721"
      ? await context.client.readContract({
          address: getAddress(input.contract_address),
          abi: ERC721_ABI,
          functionName: "isApprovedForAll",
          args: [
            getAddress(input.owner),
            getAddress(input.operator),
          ],
          ...context.blockArgs,
        })
      : await context.client.readContract({
          address: getAddress(input.contract_address),
          abi: ERC1155_ABI,
          functionName: "isApprovedForAll",
          args: [
            getAddress(input.owner),
            getAddress(input.operator),
          ],
          ...context.blockArgs,
        });

    await verifyContext(context);

    return {
      success: true,
      operation: input.operation,
      chain_id: input.chain_id,
      data: {
        standard: input.standard,
        contract_address: getAddress(input.contract_address),
        owner: getAddress(input.owner),
        operator: getAddress(input.operator),
        approved,
        provenance: buildProvenance(context),
      },
    };
  } catch (error) {
    throw normalizeReadError(error);
  }
}
