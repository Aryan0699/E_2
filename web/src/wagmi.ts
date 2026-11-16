import { defineChain, type Chain } from 'viem';
import { createConfig, http, injected } from 'wagmi';

import { appConfig } from './config.js';

/**
 * Chains come from configuration, not from code: VITE_CHAIN_IDS lists them, and each needs VITE_RPC_URL_<id>
 * (optionally VITE_CHAIN_NAME_<id> and VITE_CHAIN_SYMBOL_<id>). The app itself reads nothing from the chain (the
 * backend verifies); these details only let the wallet switch to, or add, the right network. Defining chains this
 * way also keeps viem's full chain list (hundreds of chains) out of the bundle.
 *
 * Only injected wallets (MetaMask and other browser wallets) for now; other connectors (WalletConnect, Coinbase)
 * plug in here.
 */
const chains: Chain[] = appConfig.chains.map((chain) => defineChain({
  id: chain.id,
  name: chain.name,
  nativeCurrency: { name: chain.symbol, symbol: chain.symbol, decimals: 18 },
  rpcUrls: { default: { http: [chain.rpcUrl] } },
}));
/** Undefined when no chain is configured; the app then explains what to set instead of failing blank. */
export const wagmiConfig = chains.length === 0 ? undefined : createConfig({
  chains: chains as [Chain, ...Chain[]],
  connectors: [injected()],
  transports: Object.fromEntries(chains.map((chain) => [chain.id, http(chain.rpcUrls.default.http[0])])),
});
