// tokens.ts
// A small, hand-checked registry of well-known token contracts, so the model never has to
// write a contract address from memory (it got USDC's wrong: one character missing).
//
//   symbol + chain id → { address, decimals }      via the lookup_token tool (Executor only)
//
// Every address is stored in EIP-55 checksum form; scripts/offline-checks.ts verifies the
// checksums, so a typo here fails the tests instead of reaching a tool.
// Add entries only from the token issuer's own documentation.

import { tool } from "@openai/agents";
import { z } from "zod";
import type { ToolInfo } from "../ports/tool-provider.js";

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
  { symbol: "USDC", name: "USD Coin (Circle testnet)", chainId: 11155111, address: "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238", decimals: 6 },
  { symbol: "LINK", name: "ChainLink Token", chainId: 11155111, address: "0x779877A7B0D9E8603169DdbD7836e478b4624789", decimals: 18 },
];

export type LookupResult =
  | { found: true; symbol: string; name: string; chain_id: number; chain: string; address: string; decimals: number; source: "local_registry" }
  | { error: { code: "TOKEN_NOT_IN_REGISTRY" | "CHAIN_NOT_IN_REGISTRY"; message: string; known: string[] } };

export function lookupToken(symbol: string, chainId: number): LookupResult {
  const wanted = symbol.trim().toUpperCase();
  if (!CHAIN_NAMES[chainId]) {
    return {
      error: {
        code: "CHAIN_NOT_IN_REGISTRY",
        message: `The registry has no tokens for chain ${chainId}.`,
        known: Object.entries(CHAIN_NAMES).map(([id, name]) => `${id} (${name})`),
      },
    };
  }
  const entry = TOKENS.find((t) => t.chainId === chainId && t.symbol === wanted);
  if (!entry) {
    return {
      error: {
        code: "TOKEN_NOT_IN_REGISTRY",
        message: `${wanted} is not in the registry for ${CHAIN_NAMES[chainId]}. Do not guess its address: ask the user for the contract address.`,
        known: TOKENS.filter((t) => t.chainId === chainId).map((t) => t.symbol),
      },
    };
  }
  return {
    found: true,
    symbol: entry.symbol,
    name: entry.name,
    chain_id: entry.chainId,
    chain: CHAIN_NAMES[entry.chainId]!,
    address: entry.address,
    decimals: entry.decimals,
    source: "local_registry",
  };
}

const DESCRIPTION =
  "Look up the verified contract address and decimals of a well-known token by symbol and chain id. " +
  `Chains: ${Object.entries(CHAIN_NAMES).map(([id, name]) => `${name} = ${id}`).join(", ")}. ` +
  "Use this for every token named by symbol (e.g. USDC, DAI) instead of writing an address yourself.";

/** For the Planner's capability list (same first sentence the Executor's tool shows). */
export const TOKEN_REGISTRY_INFO: ToolInfo = { name: "lookup_token", description: DESCRIPTION };

/** Local function tool (not MCP): read-only, no network, no DB. */
export const lookupTokenTool = tool({
  name: "lookup_token",
  description: DESCRIPTION,
  parameters: z.object({
    symbol: z.string().min(1).max(20).describe("Token symbol, e.g. USDC"),
    chain_id: z.number().int().positive().describe("Chain id, e.g. 1 for Ethereum mainnet, 11155111 for Sepolia"),
  }),
  execute: async ({ symbol, chain_id }) => JSON.stringify(lookupToken(symbol, chain_id)),
});
