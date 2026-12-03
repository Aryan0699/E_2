import { getConfig } from "../../config/env.js";
import { ToolError, cancelled, withTimeout } from "../utils/errors.js";

// From HTTP_TIMEOUT_MS (config/env.ts); read per call so tests can override it.
const timeoutMs = () => getConfig().tools.httpTimeoutMs;
const COINGECKO_BASE_URL = "https://api.coingecko.com/api/v3";
const COINGECKO_PRO_BASE_URL = "https://pro-api.coingecko.com/api/v3";
const configuredFiatFetchUrl = (): string | undefined => {
    const fromConfig = getConfig().tools.fiatFetchUrl;
    if (fromConfig) return fromConfig.replace(/\/+$/, "");
    const fromEnv = process.env.FIAT_FETCH_URL?.trim();
    return fromEnv ? fromEnv.replace(/\/+$/, "") : undefined;
};
const isCoinPaprikaUrl = (baseUrl: string): boolean => {
    try {
        return new URL(baseUrl).hostname.toLowerCase().includes("coinpaprika");
    } catch {
        return baseUrl.toLowerCase().includes("coinpaprika");
    }
};

// ─── CoinGecko symbol → ID map ────────────────────────────────────────────────
export const COINGECKO_MAP: Record<string, string> = {
    BTC: "bitcoin", ETH: "ethereum", SOL: "solana", BNB: "binancecoin",
    XRP: "ripple", ADA: "cardano", DOGE: "dogecoin", AVAX: "avalanche-2",
    LINK: "chainlink", MATIC: "matic-network", POL: "polygon-ecosystem-token",
    UNI: "uniswap", AAVE: "aave", DAI: "dai", USDC: "usd-coin", USDT: "tether",
    WBTC: "wrapped-bitcoin", WETH: "weth", ARB: "arbitrum", OP: "optimism",
    SHIB: "shiba-inu", PEPE: "pepe", NEAR: "near", SUI: "sui", APT: "aptos",
    LDO: "lido-dao",
};

export const FIAT_CURRENCIES = new Set([
    "USD","EUR","GBP","INR","JPY","CAD","AUD","CHF","CNY",
    "SGD","AED","KRW","BRL","HKD","NZD","SEK","NOK","TRY","ZAR",
]);

export const COINPAPRIKA_MAP: Record<string, string> = {
    BTC: "btc-bitcoin", ETH: "eth-ethereum", SOL: "sol-solana", BNB: "bnb-binance-coin",
    XRP: "xrp-xrp", ADA: "ada-cardano", DOGE: "doge-dogecoin", AVAX: "avax-avalanche",
    LINK: "link-chainlink", MATIC: "matic-polygon", POL: "pol-polygon-ecosystem-token",
    UNI: "uni-uniswap", AAVE: "aave-new", DAI: "dai-dai", USDC: "usdc-usd-coin", USDT: "usdt-tether",
    WBTC: "wbtc-wrapped-bitcoin", WETH: "weth-weth", ARB: "arb-arbitrum", OP: "op-optimism",
    SHIB: "shib-shiba-inu", PEPE: "pepe-pepe", NEAR: "near-near-protocol", SUI: "sui-sui",
    APT: "apt-aptos", LDO: "ldo-lido-dao",
};

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Wraps fetch + status check + JSON parsing, and maps every failure to a ToolError.
// Messages never include URLs (they can contain the API key); the original
// error goes into `cause`, which stays server-side.
async function getJson(url: string, headers: Record<string, string>, signal?: AbortSignal): Promise<any> {
    let res: Response;
    try {
        res = await fetch(url, { headers, signal: withTimeout(signal, timeoutMs()) });
    } catch (e: any) {
        if (signal?.aborted) throw cancelled(e);
        if (e?.name === "TimeoutError") {
            throw new ToolError("TIMEOUT", `The exchange-rate service did not respond within ${timeoutMs() / 1000}s.`, { cause: e });
        }
        throw new ToolError("EXCHANGE_RATE_UPSTREAM_FAILED", "Could not reach the exchange-rate service.", { cause: e });
    }

    if (!res.ok) {
        const cause = new Error(`HTTP ${res.status}`);
        if (res.status === 429) {
            throw new ToolError("UPSTREAM_RATE_LIMITED", "The exchange-rate service is rate limiting requests.", { cause });
        }
        if (res.status === 401 || res.status === 403) {
            // Bad or missing credentials are our configuration problem, not the user's
            throw new ToolError("INTERNAL_ERROR", "Exchange-rate service rejected our credentials.", { cause });
        }
        throw new ToolError(
            "EXCHANGE_RATE_UPSTREAM_FAILED",
            `Exchange-rate service returned an error (HTTP ${res.status}).`,
            { cause }
        );
    }

    try {
        return await res.json();
    } catch (e: any) {
        if (signal?.aborted) throw cancelled(e);
        throw new ToolError("EXCHANGE_RATE_UPSTREAM_FAILED", "Exchange-rate service returned an unreadable response.", { cause: e });
    }
}

// Returns null only when the search worked but found no match.
// Network / HTTP failures throw an upstream ToolError instead of looking like "unknown token".
export async function resolveCoinId(
    symbol: string,
    apiKey: string,
    signal?: AbortSignal,
    baseUrl = COINGECKO_BASE_URL,
): Promise<string | null> {
    if (COINGECKO_MAP[symbol]) return COINGECKO_MAP[symbol];

    const url = `${baseUrl}/search?query=${encodeURIComponent(symbol)}`;
    const headers: Record<string, string> = { Accept: "application/json" };
    if (apiKey) headers[apiKey.startsWith("CG-") ? "x-cg-demo-api-key" : "x-cg-pro-api-key"] = apiKey;
    const data = await getJson(url, headers, signal);
    const coins: any[] = data.coins ?? [];
    const exact = coins.find((c: any) => c.symbol?.toUpperCase() === symbol);
    return exact?.id ?? coins[0]?.id ?? null;
}

async function resolveCoinPaprikaId(symbol: string, baseUrl: string, signal?: AbortSignal): Promise<string | null> {
    if (COINPAPRIKA_MAP[symbol]) return COINPAPRIKA_MAP[symbol];

    const url = `${baseUrl}/search?q=${encodeURIComponent(symbol)}&c=currencies&limit=10`;
    const data = await getJson(url, { Accept: "application/json" }, signal);
    const coins: any[] = data.currencies ?? [];
    const exact = coins.find((c: any) => c.symbol?.toUpperCase() === symbol);
    return exact?.id ?? coins[0]?.id ?? null;
}

async function fetchCoinPaprikaRate(
    baseUrl: string,
    base: string,
    target: string,
    bFiat: boolean,
    tFiat: boolean,
    signal?: AbortSignal,
): Promise<string> {
    const headers: Record<string, string> = { Accept: "application/json" };

    // ── 1. FIAT → FIAT (pivot through BTC ticker quotes) ────────────────
    if (bFiat && tFiat) {
        const data = await getJson(`${baseUrl}/tickers/btc-bitcoin?quotes=${encodeURIComponent(`${base},${target}`)}`, headers, signal);
        const bVal = parseFloat(data?.quotes?.[base]?.price);
        const tVal = parseFloat(data?.quotes?.[target]?.price);
        if (!bVal || !tVal) throw rateUnavailable(`No exchange rate available for ${base}/${target}.`);
        return fmt("FIAT TO FIAT", base, target, tVal / bVal);
    }

    // ── 2. FIAT → TOKEN (invert) ────────────────────────────────────────
    if (bFiat && !tFiat) {
        const id = await resolveCoinPaprikaId(target, baseUrl, signal);
        if (!id) throw unknownAsset(target, "targetAsset");
        const data = await getJson(`${baseUrl}/tickers/${encodeURIComponent(id)}?quotes=${encodeURIComponent(base)}`, headers, signal);
        const tokenPriceInFiat = parseFloat(data?.quotes?.[base]?.price);
        if (!tokenPriceInFiat) throw rateUnavailable(`No price available for ${target} in ${base}.`);
        return fmt("FIAT TO TOKEN", base, target, 1 / tokenPriceInFiat, `1 ${target} = ${tokenPriceInFiat.toFixed(2)} ${base}`);
    }

    // ── 3. TOKEN → FIAT ─────────────────────────────────────────────────
    if (!bFiat && tFiat) {
        const id = await resolveCoinPaprikaId(base, baseUrl, signal);
        if (!id) throw unknownAsset(base, "baseAsset");
        const data = await getJson(`${baseUrl}/tickers/${encodeURIComponent(id)}?quotes=${encodeURIComponent(target)}`, headers, signal);
        const rate = parseFloat(data?.quotes?.[target]?.price);
        if (!rate) throw rateUnavailable(`No price available for ${base} in ${target}.`);
        return fmt("TOKEN TO FIAT", base, target, rate);
    }

    // ── 4. TOKEN → TOKEN ────────────────────────────────────────────────
    const [baseId, targetId] = await Promise.all([
        resolveCoinPaprikaId(base, baseUrl, signal),
        resolveCoinPaprikaId(target, baseUrl, signal),
    ]);
    if (!baseId) throw unknownAsset(base, "baseAsset");
    if (!targetId) throw unknownAsset(target, "targetAsset");
    const [baseData, targetData] = await Promise.all([
        getJson(`${baseUrl}/tickers/${encodeURIComponent(baseId)}?quotes=USD`, headers, signal),
        getJson(`${baseUrl}/tickers/${encodeURIComponent(targetId)}?quotes=USD`, headers, signal),
    ]);
    const baseUsd = parseFloat(baseData?.quotes?.USD?.price);
    const targetUsd = parseFloat(targetData?.quotes?.USD?.price);
    if (!baseUsd || !targetUsd) {
        throw rateUnavailable(`No USD price available to compute the ${base}/${target} rate.`);
    }
    const rate = baseUsd / targetUsd;
    const inverse = targetUsd / baseUsd;
    const note = `${base}: $${baseUsd.toFixed(4)} | ${target}: $${targetUsd.toFixed(4)} | 1 ${target} = ${inverse.toFixed(8)} ${base}`;
    return fmt("TOKEN TO TOKEN", base, target, rate, note);
}

export function fmt(mode: string, base: string, target: string, rate: number, note?: string): string {
    let out = `\n LIVE EXCHANGE RATE (${mode})\n`;
    out += `  Mode:          ${mode}\n`;
    out += `  Base:          ${base}\n`;
    out += `  Target:        ${target}\n`;
    if (note) out += `  Info:          ${note}\n`;
    out += `  Conversion:    1 ${base} -> ${target}\n`;
    out += `  Exchange Rate: ${rate.toFixed(8)} ${target}\n`;
    out += `  Raw Float:     ${rate}\n`;
    return out;
}

function unknownAsset(symbol: string, field: "baseAsset" | "targetAsset"): ToolError {
    return new ToolError("ASSET_NOT_FOUND", `Asset "${symbol}" is not recognized.`, {
        details: [{ field, issue: "unknown asset symbol" }],
    });
}

function rateUnavailable(message: string): ToolError {
    return new ToolError("RATE_UNAVAILABLE", message);
}

// ─── Main function (previously the tool's execute body) ───────────────────────
// Supports Fiat↔Fiat, Fiat↔Crypto, Crypto↔Crypto, Token↔Token.
// API key defaults to the FIAT_FETCH env variable.
export async function fetchExchangeRate(
    baseAsset: string,
    targetAsset: string,
    apiKeyOverride?: string,
    signal?: AbortSignal
): Promise<string> {
    // Input validation
    const inputProblems: { field: string; issue: string }[] = [];
    if (typeof baseAsset !== "string" || !baseAsset.trim()) {
        inputProblems.push({ field: "baseAsset", issue: "must be a non-empty symbol" });
    }
    if (typeof targetAsset !== "string" || !targetAsset.trim()) {
        inputProblems.push({ field: "targetAsset", issue: "must be a non-empty symbol" });
    }
    if (inputProblems.length > 0) {
        throw new ToolError("INVALID_INPUT", "Invalid arguments.", { details: inputProblems });
    }

    // ── 0. ETH UNIT CONVERSION (fixed protocol constants, no API call) ──
    // 1 ETH = 10^18 WEI, 1 GWEI = 10^9 WEI. Rates are emitted as exact decimal
    // strings (no float / exponent notation) so downstream math stays precise.
    const unitBase   = baseAsset.trim().toUpperCase();
    const unitTarget = targetAsset.trim().toUpperCase();
    const ETH_UNIT_EXP: Record<string, number> = { ETH: 18, GWEI: 9, WEI: 0 };
    if (unitBase in ETH_UNIT_EXP && unitTarget in ETH_UNIT_EXP && unitBase !== unitTarget) {
        const diff = ETH_UNIT_EXP[unitBase]! - ETH_UNIT_EXP[unitTarget]!;
        const rateStr = diff >= 0 ? "1" + "0".repeat(diff) : "0." + "0".repeat(-diff - 1) + "1";
        let out = `\n ETH UNIT CONVERSION (fixed constant)\n`;
        out += `  Mode:          ETH UNIT CONVERSION\n`;
        out += `  Base:          ${unitBase}\n`;
        out += `  Target:        ${unitTarget}\n`;
        out += `  Info:          1 ETH = 10^18 WEI, 1 GWEI = 10^9 WEI (protocol constant, not a market price)\n`;
        out += `  Conversion:    1 ${unitBase} -> ${unitTarget}\n`;
        out += `  Exchange Rate: ${rateStr} ${unitTarget}\n`;
        out += `  Raw Float:     ${rateStr}\n`;
        return out;
    }

    const customBaseUrl = configuredFiatFetchUrl();
    const base   = baseAsset.trim().toUpperCase();
    const target = targetAsset.trim().toUpperCase();
    const bFiat  = FIAT_CURRENCIES.has(base);
    const tFiat  = FIAT_CURRENCIES.has(target);

    if (customBaseUrl && isCoinPaprikaUrl(customBaseUrl)) {
        return fetchCoinPaprikaRate(customBaseUrl, base, target, bFiat, tFiat, signal);
    }

    const apiKey = (apiKeyOverride ?? process.env.FIAT_FETCH)?.trim() ?? "";
    if (!customBaseUrl && !apiKey) {
        throw new ToolError("INTERNAL_ERROR", "Exchange-rate service is not configured.", {
            cause: new Error("Missing FIAT_FETCH env variable."),
        });
    }

    const isDemo = apiKey.startsWith("CG-");
    // Paid (non "CG-") keys only work on the pro host.
    const cgBaseUrl = customBaseUrl ?? (apiKey && !isDemo ? COINGECKO_PRO_BASE_URL : COINGECKO_BASE_URL);
    const headers: Record<string, string> = {
        Accept: "application/json",
        "User-Agent": "Mozilla/5.0",
        ...(apiKey ? { [isDemo ? "x-cg-demo-api-key" : "x-cg-pro-api-key"]: apiKey } : {}),
    };
    const priceUrl = `${cgBaseUrl}/simple/price`;

    // ── 1. FIAT → FIAT ──────────────────────────────────────────────────
    if (bFiat && tFiat) {
        const url = `${cgBaseUrl}/exchange_rates${isDemo ? `?x_cg_demo_api_key=${apiKey}` : ""}`;
        const data = await getJson(url, headers, signal);
        const rates = data.rates ?? {};
        const bVal  = parseFloat(rates[base.toLowerCase()]?.value);
        const tVal  = parseFloat(rates[target.toLowerCase()]?.value);
        if (!bVal || !tVal) throw rateUnavailable(`No exchange rate available for ${base}/${target}.`);
        const rate = tVal / bVal;
        return fmt("FIAT TO FIAT", base, target, rate);
    }

    // ── 2. FIAT → TOKEN (invert) ────────────────────────────────────────
    if (bFiat && !tFiat) {
        const id = await resolveCoinId(target, apiKey, signal, cgBaseUrl);
        if (!id) throw unknownAsset(target, "targetAsset");
        const params = new URLSearchParams({ ids: id, vs_currencies: base.toLowerCase(), precision: "full" });
        if (isDemo) params.set("x_cg_demo_api_key", apiKey);
        const data = await getJson(`${priceUrl}?${params}`, headers, signal);
        const tokenPriceInFiat = parseFloat(data[id]?.[base.toLowerCase()]);
        if (!tokenPriceInFiat) throw rateUnavailable(`No price available for ${target} in ${base}.`);
        const rate = 1 / tokenPriceInFiat;
        return fmt("FIAT TO TOKEN", base, target, rate, `1 ${target} = ${tokenPriceInFiat.toFixed(2)} ${base}`);
    }

    // ── 3. TOKEN → FIAT ─────────────────────────────────────────────────
    if (!bFiat && tFiat) {
        const id = await resolveCoinId(base, apiKey, signal, cgBaseUrl);
        if (!id) throw unknownAsset(base, "baseAsset");
        const params = new URLSearchParams({ ids: id, vs_currencies: target.toLowerCase(), precision: "full" });
        if (isDemo) params.set("x_cg_demo_api_key", apiKey);
        const data = await getJson(`${priceUrl}?${params}`, headers, signal);
        const rate = parseFloat(data[id]?.[target.toLowerCase()]);
        if (!rate) throw rateUnavailable(`No price available for ${base} in ${target}.`);
        return fmt("TOKEN TO FIAT", base, target, rate);
    }

    // ── 4. TOKEN → TOKEN (Crypto↔Crypto / Token↔Token / mixed) ─────────
    const baseId   = await resolveCoinId(base, apiKey, signal, cgBaseUrl);
    const targetId = await resolveCoinId(target, apiKey, signal, cgBaseUrl);
    if (!baseId)   throw unknownAsset(base, "baseAsset");
    if (!targetId) throw unknownAsset(target, "targetAsset");
    const params = new URLSearchParams({ ids: `${baseId},${targetId}`, vs_currencies: "usd", precision: "full" });
    if (isDemo) params.set("x_cg_demo_api_key", apiKey);
    const data = await getJson(`${priceUrl}?${params}`, headers, signal);
    const baseUsd   = parseFloat(data[baseId]?.usd);
    const targetUsd = parseFloat(data[targetId]?.usd);
    if (!baseUsd || !targetUsd) {
        throw rateUnavailable(`No USD price available to compute the ${base}/${target} rate.`);
    }
    const rate    = baseUsd / targetUsd;
    const inverse = targetUsd / baseUsd;
    const note    = `${base}: $${baseUsd.toFixed(4)} | ${target}: $${targetUsd.toFixed(4)} | 1 ${target} = ${inverse.toFixed(8)} ${base}`;
    return fmt("TOKEN TO TOKEN", base, target, rate, note);
}
