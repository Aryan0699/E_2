import "dotenv/config";
import { createPublicClient, http, type Chain, type PublicClient } from "viem";
import { ReadChainError } from "../errors.js";
import { sepolia, mainnet, polygon, optimism, arbitrum, base } from "viem/chains";

const chains = new Map<number, Chain>([
  [1, mainnet], [11155111, sepolia], [137, polygon],
  [10, optimism], [42161, arbitrum], [8453, base],
]);

const clients = new Map<number, PublicClient>();

export function getPublicClient(chainId: number): PublicClient {
  const cached = clients.get(chainId);
  if (cached) return cached;

  const chain = chains.get(chainId);
  if (!chain) throw new ReadChainError("UNSUPPORTED_CHAIN", {
    hint: `Use one of the supported chain_id values: ${[...chains.keys()].join(", ")}.`,
    details: [{ field: "chain_id", issue: `${chainId} is not supported` }],
  });

  const envName = `RPC_URL_${chainId}`;
  const url = process.env[envName] ??
    (chainId === 11155111 ? process.env.SEPOLIA_RPC_URL : undefined) ??
    (chainId === 1 ? process.env.MAINNET_RPC_URL : undefined);

  if (!url) throw new Error(`Missing RPC URL. Set ${envName} in .env`);

  const client = createPublicClient({ chain, transport: http(url, { timeout: 15_000, retryCount: 2 }) }) as PublicClient;
  clients.set(chainId, client);
  return client;
}
