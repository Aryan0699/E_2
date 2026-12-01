import { erc20Abi, formatUnits } from "viem";
import { readContracts } from "wagmi/actions";
import { wagmiConfig } from "./wagmi";

export interface TokenInfo {
  readonly symbol: string;
  readonly decimals: number;
}

const cache = new Map<string, Promise<TokenInfo | null>>();

/** Reads an ERC-20's symbol and decimals from the chain (cached). Null when the contract does not answer. */
export function tokenInfo(chainId: number, address: string): Promise<TokenInfo | null> {
  const key = `${chainId}:${address.toLowerCase()}`;
  let pending = cache.get(key);
  if (!pending) {
    pending = (async () => {
      if (!wagmiConfig) return null;
      const token = { address: address as `0x${string}`, abi: erc20Abi, chainId } as const;
      const [symbol, decimals] = await readContracts(wagmiConfig, {
        allowFailure: true,
        contracts: [{ ...token, functionName: "symbol" }, { ...token, functionName: "decimals" }],
      });
      if (symbol.status !== "success" || decimals.status !== "success") return null;
      return { symbol: symbol.result, decimals: decimals.result };
    })().catch(() => null);
    cache.set(key, pending);
  }
  return pending;
}

/** Raw token units to a short decimal string, e.g. 1500000 with 6 decimals → "1.5". */
export function formatToken(raw: string, decimals: number, digits = 4): string {
  const [whole, fraction = ""] = formatUnits(BigInt(raw), decimals).split(".");
  const trimmed = fraction.slice(0, digits).replace(/0+$/, "");
  return trimmed ? `${whole}.${trimmed}` : whole;
}
