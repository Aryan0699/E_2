import { defineChain, type Chain } from "viem";
import { createConfig, http, injected } from "wagmi";

import { appConfig } from "../../config/env";

/**
 * Chains come from configuration (VITE_CHAIN_IDS + VITE_RPC_URL_<id>), not code. The app reads nothing from the chain
 * itself (the backend verifies); these only let the wallet switch to, or add, the right network.
 *
 * Browser-injected wallets (MetaMask, Rabby, Brave, …) for now; WalletConnect / Coinbase plug in here.
 */
const chains: Chain[] = appConfig.chains.map((chain) =>
  defineChain({
    id: chain.id,
    name: chain.name,
    nativeCurrency: { name: chain.symbol, symbol: chain.symbol, decimals: 18 },
    rpcUrls: { default: { http: [chain.rpcUrl] } },
  }),
);

/** Undefined when no chain is configured; the app then explains what to set instead of failing blank. */
export const wagmiConfig =
  chains.length === 0
    ? undefined
    : createConfig({
        chains: chains as [Chain, ...Chain[]],
        connectors: [injected()],
        transports: Object.fromEntries(chains.map((chain) => [chain.id, http(chain.rpcUrls.default.http[0])])),
      });
