import { createPublicClient, defineChain, http, type Chain, type PublicClient } from "viem";
import { ReadChainError } from "../errors.js";
import { sepolia, mainnet, polygon, optimism, arbitrum, base } from "viem/chains";
import { userRpcUrl } from '../../../../../secrets/rpc-endpoints.js';

/** Chains viem knows in detail. Any other chain works too, as long as it has an RPC URL configured. */
const knownChains = new Map<number, Chain>([
  [1, mainnet], [11155111, sepolia], [137, polygon],
  [10, optimism], [42161, arbitrum], [8453, base],
]);

const clients = new Map<string, PublicClient>();

/** The RPC URL configured for a chain: RPC_URL_<chainId>, or the older SEPOLIA_RPC_URL / MAINNET_RPC_URL names. */
function rpcUrlFor(chainId: number): string | undefined {
  const url =
    process.env[`RPC_URL_${chainId}`] ??
    (chainId === 11155111 ? process.env.SEPOLIA_RPC_URL : undefined) ??
    (chainId === 1 ? process.env.MAINNET_RPC_URL : undefined);
  return userRpcUrl(chainId, url?.trim() || undefined);
}

/** Chain ids that can be read right now: every chain with an RPC URL configured. */
export function supportedChainIds(): number[] {
  const ids = new Set<number>();
  for (const name of Object.keys(process.env)) {
    const match = /^RPC_URL_(\d+)$/.exec(name);
    if (match && process.env[name]?.trim()) ids.add(Number(match[1]));
  }
  if (rpcUrlFor(1)) ids.add(1);
  if (rpcUrlFor(11155111)) ids.add(11155111);
  return [...ids].sort((a, b) => a - b);
}

export function getPublicClient(chainId: number): PublicClient {
  const url = rpcUrlFor(chainId);
  if (!url) {
    const supported = supportedChainIds();
    throw new ReadChainError("UNSUPPORTED_CHAIN", {
      hint: supported.length > 0
        ? `Use one of the configured chain_id values: ${supported.join(", ")}.`
        : "No chain has an RPC URL configured on this server.",
      details: [{ field: "chain_id", issue: `${chainId} has no RPC URL configured (RPC_URL_${chainId})` }],
    });
  }
  const cacheKey = `${chainId}:${url}`;
  const cached = clients.get(cacheKey);
  if (cached) return cached;

  // A chain viem does not know (e.g. a local Anvil node, 31337) is read as a plain EVM chain.
  const chain = knownChains.get(chainId) ?? defineChain({
    id: chainId,
    name: `Chain ${chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [url] } },
  });
  const client = createPublicClient({ chain, transport: http(url, { timeout: 15_000, retryCount: 2 }) }) as PublicClient;
  clients.set(cacheKey, client);
  return client;
}
