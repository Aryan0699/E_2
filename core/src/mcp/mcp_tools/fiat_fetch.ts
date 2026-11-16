import { z } from "zod";
import { fetchExchangeRate } from "../../tools/fiat_exchange_rate.js";
import type { ToolContext } from "../define_tool.js";

export const FiatFetchSchema = z.object({
  base_asset: z.string().describe("Asset to convert from, e.g. ETH, BTC, USD"),
  target_asset: z.string().describe("Asset to convert to, e.g. USD, EUR, ETH"),
});

export async function fiatFetch(args: z.infer<typeof FiatFetchSchema>, ctx: ToolContext = {}) {
  return fetchExchangeRate(args.base_asset, args.target_asset, undefined, ctx.signal);
}