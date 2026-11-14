
import "dotenv/config";

import {
  createPublicClient,
  http,
  type Chain,
  type PublicClient
} from "viem";

import { SUPPORTED_CHAINS } from "../config/chains.js";

type ChainConfig = {
  chain: Chain;
  rpc_env: string;
};

const clientCache = new Map<number, PublicClient>();

export function getPublicClient(chainId: number): PublicClient {
  const config = SUPPORTED_CHAINS[
    chainId as keyof typeof SUPPORTED_CHAINS
  ] as ChainConfig | undefined;

  if (!config) {
    throw new Error(`Unsupported chain ID: ${chainId}`);
  }

  // Reuse an existing client for this chain.
  const cachedClient = clientCache.get(chainId);

  if (cachedClient) {
    return cachedClient;
  }

  const rpcUrl = process.env[config.rpc_env];

  if (!rpcUrl) {
    throw new Error(
      `Missing RPC configuration: ${config.rpc_env}`
    );
  }

  let parsedUrl: URL;

  try {
    parsedUrl = new URL(rpcUrl);
  } catch {
    throw new Error(`Invalid RPC URL in ${config.rpc_env}`);
  }

  if (
    parsedUrl.protocol !== "https:" &&
    parsedUrl.protocol !== "http:"
  ) {
    throw new Error("RPC URL must use HTTP or HTTPS");
  }

  const client = createPublicClient({
    chain: config.chain,
    transport: http(rpcUrl, {
      timeout: 10_000,
      retryCount: 2
    })
  });

  clientCache.set(chainId, client);

  return client;
}
