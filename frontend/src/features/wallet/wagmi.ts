import { defineChain, type Chain } from "viem";
import { createConfig, http, injected } from "wagmi";

import { appConfig } from "../../config/env";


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
