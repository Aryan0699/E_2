
import { mainnet, sepolia } from "viem/chains";

export const SUPPORTED_CHAINS = {
  1: {
    chain: mainnet,
    rpc_env: "ETHEREUM_MAINNET_RPC_URL"
  },
  11155111: {
    chain: sepolia,
    rpc_env: "SEPOLIA_RPC_URL"
  }
} as const;

export type SupportedChainId = keyof typeof SUPPORTED_CHAINS;
