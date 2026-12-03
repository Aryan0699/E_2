import { z } from "zod";
import { fetchExchangeRate } from "./fiat_exchange_rate.js";
import type { ToolContext } from "../define_tool.js";
import { userApiKey } from "../user-api-keys.js";

export const FiatFetchSchema = z.object({
  base_asset: z.string().describe("Asset to convert from, e.g. ETH, BTC, USD"),
  target_asset: z.string().describe("Asset to convert to, e.g. USD, EUR, ETH"),
});

export async function fiatFetch(args: z.infer<typeof FiatFetchSchema>, ctx: ToolContext = {}) {
  // The caller's own CoinGecko key (Settings → API keys), else the server's FIAT_FETCH.
  return fetchExchangeRate(args.base_asset, args.target_asset, userApiKey("coingecko"), ctx.signal);
}