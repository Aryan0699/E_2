import type { BlockTag } from "viem";
import {
  formatEther,
  formatUnits
} from "viem";

import { getPublicClient } from "../clients/viem-client.js";
import type { ReadChainInput } from "../schemas/read-chain.schema.js";

import { verifyBlockHashAfterRead } from "./provenance.js";

import {
  ReadChainError,
  normalizeReadError,
  validateAddress,
  getBlockReference
} from "./account.reader.js";

type TokenMetadataOperation = Extract<
  ReadChainInput,
  { operation: "token_metadata" }
>;

type TokenBalanceOperation = Extract<
  ReadChainInput,
  { operation: "token_balance" }
>;

type TokenAllowanceOperation = Extract<
  ReadChainInput,
  { operation: "token_allowance" }
>;

type TokenTotalSupplyOperation = Extract<
  ReadChainInput,
  { operation: "token_total_supply" }
>;

const erc20Abi = [
  {
    type: "function",
    name: "name",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "string" }]
  },
  {
    type: "function",
    name: "symbol",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "string" }]
  },
  {
    type: "function",
    name: "decimals",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint8" }]
  },
  {
    type: "function",
    name: "balanceOf",
    stateMutability: "view",
    inputs: [{ name: "account", type: "address" }],
    outputs: [{ name: "", type: "uint256" }]
  },
  {
    type: "function",
    name: "allowance",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" }
    ],
    outputs: [{ name: "", type: "uint256" }]
  },
  {
    type: "function",
    name: "totalSupply",
    stateMutability: "view",
    inputs: [],
    outputs: [{ name: "", type: "uint256" }]
  }
] as const;

type ReadContext = {
  blockNumber: bigint | undefined;
  blockHash: `0x${string}` | null;
  blockTag: BlockTag | undefined;
  consistency: "pinned_block" | "pending_state_not_pinned";
    blockArgs:
    | { blockNumber: bigint }
    | { blockTag: "pending" }
    | {};
};

async function resolveReadContext(
  client: ReturnType<typeof getPublicClient>,
  blockReference: TokenMetadataOperation["block_reference"]
): Promise<ReadContext> {
  const reference = getBlockReference(blockReference);

  let blockNumber = reference.blockNumber;
  let blockTag = reference.blockTag;
  let blockHash: `0x${string}` | null = null;

  let consistency:
    | "pinned_block"
    | "pending_state_not_pinned" = "pinned_block";

  if (blockTag === "pending") {
    consistency = "pending_state_not_pinned";
  } else {
    const block =
      blockNumber !== undefined
        ? await client.getBlock({ blockNumber })
        : await client.getBlock({
            blockTag: blockTag ?? "latest"
          });

    if (block.number === null || block.hash === null) {
      throw new ReadChainError(
        "BLOCK_PROVENANCE_UNAVAILABLE",
        "The RPC provider did not return complete block provenance."
      );
    }

    blockNumber = block.number;
    blockHash = block.hash;
    blockTag = undefined;
  }

  const blockArgs =
    blockNumber !== undefined
      ? { blockNumber }
      : blockTag === "pending"
        ? { blockTag: "pending" as const }
        : {};

  return {
    blockNumber,
    blockHash,
    blockTag,
    consistency,
    blockArgs
  };
}

async function verifyReadContext(
  client: ReturnType<typeof getPublicClient>,
  context: ReadContext
): Promise<void> {
  if (
    context.blockNumber !== undefined &&
    context.blockHash !== null
  ) {
    await verifyBlockHashAfterRead(
      client,
      context.blockNumber,
      context.blockHash
    );
  }
}

function buildProvenance(
  blockReference: TokenMetadataOperation["block_reference"],
  context: ReadContext
) {
  return {
    block_reference: blockReference ?? "latest",
    block_number: context.blockNumber?.toString() ?? null,
    block_hash: context.blockHash,
    consistency: context.consistency,
    block_hash_verified_after_read:
      context.blockNumber !== undefined &&
      context.blockHash !== null
  };
}

/**
 * Reads ERC-20 name, symbol and decimals.
 *
 * These are standard metadata extension methods.
 * Not every ERC-20 contract is required to implement them.
 */
export async function readTokenMetadata(
  input: TokenMetadataOperation
) {
  try {
    const client = getPublicClient(input.chain_id);
    const tokenAddress = validateAddress(input.token_address);

    const context = await resolveReadContext(
      client,
      input.block_reference
    );

    const [name, symbol, decimals] = await Promise.all([
      client.readContract({
        address: tokenAddress,
        abi: erc20Abi,
        functionName: "name",
        ...context.blockArgs
      }),
      client.readContract({
        address: tokenAddress,
        abi: erc20Abi,
        functionName: "symbol",
        ...context.blockArgs
      }),
      client.readContract({
        address: tokenAddress,
        abi: erc20Abi,
        functionName: "decimals",
        ...context.blockArgs
      })
    ]);

    await verifyReadContext(client, context);

    return {
      success: true,
      operation: input.operation,
      chain_id: input.chain_id,

      data: {
        token_address: tokenAddress,
        name,
        symbol,
        decimals
      },

      provenance: buildProvenance(
        input.block_reference,
        context
      )
    };
  } catch (error) {
    throw normalizeReadError(error);
  }
}

/**
 * Reads either native ETH or an ERC-20 token balance.
 *
 * If token_address is omitted, reads native ETH.
 * If token_address is supplied, reads ERC-20 balanceOf.
 */
export async function readTokenBalance(
  input: TokenBalanceOperation
) {
  try {
    const client = getPublicClient(input.chain_id);

    const walletAddress = validateAddress(
      input.wallet_address
    );

    const context = await resolveReadContext(
      client,
      input.block_reference
    );

    // Native ETH balance.
    if (input.token_address === undefined) {
      const balance = await client.getBalance({
        address: walletAddress,
        ...context.blockArgs
      });

      await verifyReadContext(client, context);

      return {
        success: true,
        operation: input.operation,
        chain_id: input.chain_id,

        data: {
          asset_type: "native",
          asset: "ETH",
          wallet_address: walletAddress,
          raw_balance: balance.toString(),
          formatted_balance: formatEther(balance),
          decimals: 18
        },

        provenance: buildProvenance(
          input.block_reference,
          context
        )
      };
    }

    // ERC-20 token balance.
    const tokenAddress = validateAddress(
      input.token_address
    );

    const [balance, decimals] = await Promise.all([
      client.readContract({
        address: tokenAddress,
        abi: erc20Abi,
        functionName: "balanceOf",
        args: [walletAddress],
        ...context.blockArgs
      }),
      client.readContract({
        address: tokenAddress,
        abi: erc20Abi,
        functionName: "decimals",
        ...context.blockArgs
      })
    ]);

    await verifyReadContext(client, context);

    return {
      success: true,
      operation: input.operation,
      chain_id: input.chain_id,

      data: {
        asset_type: "erc20",
        token_address: tokenAddress,
        wallet_address: walletAddress,
        raw_balance: balance.toString(),
        formatted_balance: formatUnits(balance, decimals),
        decimals
      },

      provenance: buildProvenance(
        input.block_reference,
        context
      )
    };
  } catch (error) {
    throw normalizeReadError(error);
  }
}

/**
 * Reads the ERC-20 allowance granted by owner to spender.
 */
export async function readTokenAllowance(
  input: TokenAllowanceOperation
) {
  try {
    const client = getPublicClient(input.chain_id);

    const tokenAddress = validateAddress(
      input.token_address
    );

    const owner = validateAddress(input.owner);
    const spender = validateAddress(input.spender);

    const context = await resolveReadContext(
      client,
      input.block_reference
    );

    const [allowance, decimals] = await Promise.all([
      client.readContract({
        address: tokenAddress,
        abi: erc20Abi,
        functionName: "allowance",
        args: [owner, spender],
        ...context.blockArgs
      }),
      client.readContract({
        address: tokenAddress,
        abi: erc20Abi,
        functionName: "decimals",
        ...context.blockArgs
      })
    ]);

    await verifyReadContext(client, context);

    return {
      success: true,
      operation: input.operation,
      chain_id: input.chain_id,

      data: {
        token_address: tokenAddress,
        owner,
        spender,
        raw_allowance: allowance.toString(),
        formatted_allowance: formatUnits(
          allowance,
          decimals
        ),
        decimals
      },

      provenance: buildProvenance(
        input.block_reference,
        context
      )
    };
  } catch (error) {
    throw normalizeReadError(error);
  }
}

/**
 * Reads the total ERC-20 token supply.
 */
export async function readTokenTotalSupply(
  input: TokenTotalSupplyOperation
) {
  try {
    const client = getPublicClient(input.chain_id);

    const tokenAddress = validateAddress(
      input.token_address
    );

    const context = await resolveReadContext(
      client,
      input.block_reference
    );

    const [totalSupply, decimals] = await Promise.all([
      client.readContract({
        address: tokenAddress,
        abi: erc20Abi,
        functionName: "totalSupply",
        ...context.blockArgs
      }),
      client.readContract({
        address: tokenAddress,
        abi: erc20Abi,
        functionName: "decimals",
        ...context.blockArgs
      })
    ]);

    await verifyReadContext(client, context);

    return {
      success: true,
      operation: input.operation,
      chain_id: input.chain_id,

      data: {
        token_address: tokenAddress,
        raw_total_supply: totalSupply.toString(),
        formatted_total_supply: formatUnits(
          totalSupply,
          decimals
        ),
        decimals
      },

      provenance: buildProvenance(
        input.block_reference,
        context
      )
    };
  } catch (error) {
    throw normalizeReadError(error);
  }
}
