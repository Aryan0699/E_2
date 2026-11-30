// lookup_token.ts
// A small, hand-checked registry of well-known token contracts, so the model never has to
// write a contract address from memory (it got USDC's wrong: one character missing).
//
//   symbol + chain id → { address, decimals }      served by the lookup_token MCP tool
//
// Every address is stored in EIP-55 checksum form and was checked on-chain (symbol() and
// decimals() match). test/unit/tools/token-registry.test.ts re-checks the checksums, so a
// typo here fails the tests instead of reaching a tool.
// Add entries only from the token issuer's own documentation.

import { z } from "zod";
import { ToolError } from "../utils/errors.js";
import type { ToolContext } from "../define_tool.js";

export interface TokenEntry {
  readonly symbol: string;
  readonly name: string;
  readonly chainId: number;
  readonly address: string;
  readonly decimals: number;
}

export const CHAIN_NAMES: Readonly<Record<number, string>> = {
  1: "Ethereum mainnet",
  11155111: "Sepolia testnet",
};

export const TOKENS: readonly TokenEntry[] = [
  // Ethereum mainnet
  { symbol: "USDC", name: "USD Coin", chainId: 1, address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", decimals: 6 },
  { symbol: "USDT", name: "Tether USD", chainId: 1, address: "0xdAC17F958D2ee523a2206206994597C13D831ec7", decimals: 6 },
  { symbol: "DAI", name: "Dai Stablecoin", chainId: 1, address: "0x6B175474E89094C44Da98b954EedeAC495271d0F", decimals: 18 },
  { symbol: "WETH", name: "Wrapped Ether", chainId: 1, address: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", decimals: 18 },
  { symbol: "WBTC", name: "Wrapped BTC", chainId: 1, address: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599", decimals: 8 },
  { symbol: "LINK", name: "ChainLink Token", chainId: 1, address: "0x514910771AF9Ca656af840dff83E8264EcF986CA", decimals: 18 },
  { symbol: "UNI", name: "Uniswap", chainId: 1, address: "0x1f9840a85d5aF5bf1D1762F925BDADdC4201F984", decimals: 18 },
  { symbol: "AAVE", name: "Aave Token", chainId: 1, address: "0x7Fc66500c84A76Ad7e9c93437bFc5Ac33E2DDaE9", decimals: 18 },
  // Sepolia
  { symbol: "WETH", name: "Wrapped Ether", chainId: 11155111, address: "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14", decimals: 18 },
  { symbol: "USDC", name: "USD Coin (Circle testnet)", chainId: 11155111, address: "0xDa317C1d3E835dD5F1BE459006471aCAA1289068", decimals: 6 },
  { symbol: "LINK", name: "ChainLink Token", chainId: 11155111, address: "0x779877A7B0D9E8603169DdbD7836e478b4624789", decimals: 18 },
];

// https://developers.uniswap.org/docs/protocols/v3/deployments/v3-ethereum-deployments
export const SWAP_CONTRACTS = [
  { symbol: "SWAPROUTER02", name: "Uniswap SwapRouter02", chainId: 1, address: "0x68b3465833fb72A70ecDF485E0e4C7bD8665Fc45" },
  { symbol: "QUOTERV2", name: "Uniswap V3 QuoterV2", chainId: 1, address: "0x61fFE014bA17989E743c5F6cB21bF9697530B21e" },
  { symbol: "UNISWAP_V3_FACTORY", name: "Uniswap V3 Factory", chainId: 1, address: "0x1F98431c8aD98523631AE4a59f267346ea31F984" },
  { symbol: "SWAPROUTER02", name: "Uniswap SwapRouter02", chainId: 11155111, address: "0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E" },
  { symbol: "QUOTERV2", name: "Uniswap V3 QuoterV2", chainId: 11155111, address: "0xEd1f6473345F45b75F8179591dd5bA1888cf2FB3" },
  { symbol: "UNISWAP_V3_FACTORY", name: "Uniswap V3 Factory", chainId: 11155111, address: "0x0227628f3F023bb0B980b67D528571c95c6DaC1c" },
] as const;

export interface TokenLookup {
  symbol: string;
  name: string;
  chain_id: number;
  chain: string;
  address: string;
  decimals: number;
  source: "local_registry";
}

/** symbol + chain → verified address. Throws ASSET_NOT_FOUND (never guesses) when unknown. */
export function lookupToken(symbol: string, chainId: number): TokenLookup {
  const wanted = symbol.trim().toUpperCase();
  const chain = CHAIN_NAMES[chainId];
  if (!chain) {
    throw new ToolError("ASSET_NOT_FOUND", `The token registry has no tokens for chain ${chainId}.`, {
      details: [{ field: "chain_id", issue: `supported: ${Object.entries(CHAIN_NAMES).map(([id, n]) => `${id} (${n})`).join(", ")}` }],
      hint: "Do not guess a contract address. Ask the user for the token's contract address on that chain.",
    });
  }
  const entry = TOKENS.find((t) => t.chainId === chainId && t.symbol === wanted);
  if (!entry) {
    throw new ToolError("ASSET_NOT_FOUND", `${wanted} is not in the token registry for ${chain}.`, {
      details: [{ field: "symbol", issue: `known on this chain: ${TOKENS.filter((t) => t.chainId === chainId).map((t) => t.symbol).join(", ")}` }],
      hint: "Do not guess a contract address. Ask the user for the token's contract address.",
    });
  }
  return {
    symbol: entry.symbol,
    name: entry.name,
    chain_id: entry.chainId,
    chain,
    address: entry.address,
    decimals: entry.decimals,
    source: "local_registry",
  };
}

export const LookupTokenSchema = z.object({
  symbol: z.string().trim().min(1).max(20).describe("Token symbol (USDC, WETH) or Uniswap contract key (SWAPROUTER02, QUOTERV2, UNISWAP_V3_FACTORY)."),
  chain_id: z.number().int().positive().describe("Chain id: 1 Ethereum mainnet, 11155111 Sepolia."),
});

// Local data only: no network, no database.
export async function lookupTokenMcp(args: z.infer<typeof LookupTokenSchema>, _ctx: ToolContext = {}) {
  const symbol = args.symbol.trim().toUpperCase();
  const contract = SWAP_CONTRACTS.find((entry) => entry.symbol === symbol && entry.chainId === args.chain_id);
  if (contract) {
    return {
      kind: "contract" as const,
      symbol: contract.symbol,
      name: contract.name,
      chain_id: contract.chainId,
      chain: CHAIN_NAMES[contract.chainId],
      address: contract.address,
      source: "local_registry" as const,
    };
  }
  return lookupToken(symbol, args.chain_id);
}
