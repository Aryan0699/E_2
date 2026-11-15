// ─── Resilient dynamic imports ───────────────────────────────────────────────
import { appendFileSync } from "fs";

let Agent: any, tool: any, z: any;
try {
    const agents = await import("@openai/agents");
    Agent = agents.Agent;
    tool = agents.tool;
} catch {
    Agent = class { constructor(_cfg: any) {} };
    tool = (def: any) => def;
}
try {
    const zod = await import("zod");
    z = zod.z;
} catch {
    z = {
        object: (s: any) => ({ shape: s }),
        string: () => ({ describe: (d: string) => ({ type: "string", description: d }) }),
    };
}
try {
    const dotenv = await import("dotenv");
    dotenv.config();
} catch { /* rely on --env-file=.env */ }

// ─── Logger (writes to fiat_exchange_rate.log) ────────────────────────────────
function log(level: string, msg: string) {
    const ts = new Date().toISOString();
    const line = `[${ts}] [${level.padEnd(5)}] ${msg}\n`;
    try { appendFileSync("fiat_exchange_rate.log", line); } catch {}
}

// ─── CoinGecko symbol → ID map ────────────────────────────────────────────────
const COINGECKO_MAP: Record<string, string> = {
    BTC: "bitcoin", ETH: "ethereum", SOL: "solana", BNB: "binancecoin",
    XRP: "ripple", ADA: "cardano", DOGE: "dogecoin", AVAX: "avalanche-2",
    LINK: "chainlink", MATIC: "matic-network", POL: "polygon-ecosystem-token",
    UNI: "uniswap", AAVE: "aave", DAI: "dai", USDC: "usd-coin", USDT: "tether",
    WBTC: "wrapped-bitcoin", WETH: "weth", ARB: "arbitrum", OP: "optimism",
    SHIB: "shiba-inu", PEPE: "pepe", NEAR: "near", SUI: "sui", APT: "aptos",
    LDO: "lido-dao",
};

const FIAT_CURRENCIES = new Set([
    "USD","EUR","GBP","INR","JPY","CAD","AUD","CHF","CNY",
    "SGD","AED","KRW","BRL","HKD","NZD","SEK","NOK","TRY","ZAR",
]);

// ─── Helpers ──────────────────────────────────────────────────────────────────
async function resolveCoinId(symbol: string, apiKey: string): Promise<string | null> {
    if (COINGECKO_MAP[symbol]) return COINGECKO_MAP[symbol];
    try {
        const url = `https://api.coingecko.com/api/v3/search?query=${symbol}`;
        log("INFO", `Resolving unknown symbol via search: ${url}`);
        const res = await fetch(url, { headers: { "x-cg-demo-api-key": apiKey, Accept: "application/json" } });
        if (res.ok) {
            const data = await res.json();
            const coins: any[] = data.coins ?? [];
            const exact = coins.find((c: any) => c.symbol?.toUpperCase() === symbol);
            const id = exact?.id ?? coins[0]?.id ?? null;
            log("DEBUG", `Resolved ${symbol} -> ${id}`);
            return id;
        }
        log("ERROR", `Search failed HTTP ${res.status}`);
    } catch (e: any) { log("ERROR", `resolveCoinId exception: ${e.message}`); }
    return null;
}

function fmt(mode: string, base: string, target: string, rate: number, note?: string): string {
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

// ─── Main tool ────────────────────────────────────────────────────────────────
export const fiatFetchTool = tool({
    name: "fiat_fetch",
    description: "Live exchange rate tool. Supports Fiat↔Fiat, Fiat↔Crypto, Crypto↔Crypto, Token↔Token.",
    parameters: z.object({
        baseAsset:   z.string().describe("Base asset symbol, e.g. 'ETH' or 'USD'"),
        targetAsset: z.string().describe("Target asset symbol, e.g. 'BTC' or 'EUR'"),
    }),
    async execute({ baseAsset, targetAsset }: { baseAsset: string; targetAsset: string }) {
        const apiKey = process.env.FIAT_FETCH?.trim();
        if (!apiKey) throw new Error("Missing FIAT_FETCH env variable.");

        const base   = baseAsset.trim().toUpperCase();
        const target = targetAsset.trim().toUpperCase();
        const bFiat  = FIAT_CURRENCIES.has(base);
        const tFiat  = FIAT_CURRENCIES.has(target);
        const isDemo = apiKey.startsWith("CG-");
        const authHeader = isDemo ? "x-cg-demo-api-key" : "x-cg-pro-api-key";
        const headers: Record<string, string> = {
            Accept: "application/json",
            "User-Agent": "Mozilla/5.0",
            [authHeader]: apiKey,
        };
        const priceUrl = "https://api.coingecko.com/api/v3/simple/price";

        log("INFO", `Request: ${base} -> ${target}  [bFiat=${bFiat} tFiat=${tFiat}]`);

        // ── 1. FIAT → FIAT ──────────────────────────────────────────────────
        if (bFiat && tFiat) {
            const url = `https://api.coingecko.com/api/v3/exchange_rates${isDemo ? `?x_cg_demo_api_key=${apiKey}` : ""}`;
            log("DEBUG", `FIAT->FIAT  GET ${url}`);
            const res  = await fetch(url, { headers });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            log("DEBUG", `FIAT->FIAT  raw response: ${JSON.stringify(data).slice(0, 400)}`);
            const rates = data.rates ?? {};
            const bVal  = parseFloat(rates[base.toLowerCase()]?.value);
            const tVal  = parseFloat(rates[target.toLowerCase()]?.value);
            if (!bVal || !tVal) throw new Error(`Pair not in exchange_rates: ${base}/${target}`);
            const rate = tVal / bVal;
            log("INFO", `FIAT->FIAT  rate: ${rate}`);
            return fmt("FIAT TO FIAT", base, target, rate);
        }

        // ── 2. FIAT → TOKEN (invert) ────────────────────────────────────────
        if (bFiat && !tFiat) {
            const id = await resolveCoinId(target, apiKey);
            if (!id) throw new Error(`Unknown token: ${target}`);
            const params = new URLSearchParams({ ids: id, vs_currencies: base.toLowerCase(), precision: "full" });
            if (isDemo) params.set("x_cg_demo_api_key", apiKey);
            const url = `${priceUrl}?${params}`;
            log("DEBUG", `FIAT->TOKEN  GET ${url}`);
            const res  = await fetch(url, { headers });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            log("DEBUG", `FIAT->TOKEN  raw response: ${JSON.stringify(data)}`);
            const tokenPriceInFiat = parseFloat(data[id]?.[base.toLowerCase()]);
            if (!tokenPriceInFiat) throw new Error(`No price for ${target} in ${base}`);
            const rate = 1 / tokenPriceInFiat;
            log("INFO", `FIAT->TOKEN  rate: ${rate}`);
            return fmt("FIAT TO TOKEN", base, target, rate, `1 ${target} = ${tokenPriceInFiat.toFixed(2)} ${base}`);
        }

        // ── 3. TOKEN → FIAT ─────────────────────────────────────────────────
        if (!bFiat && tFiat) {
            const id = await resolveCoinId(base, apiKey);
            if (!id) throw new Error(`Unknown token: ${base}`);
            const params = new URLSearchParams({ ids: id, vs_currencies: target.toLowerCase(), precision: "full" });
            if (isDemo) params.set("x_cg_demo_api_key", apiKey);
            const url = `${priceUrl}?${params}`;
            log("DEBUG", `TOKEN->FIAT  GET ${url}`);
            const res  = await fetch(url, { headers });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            log("DEBUG", `TOKEN->FIAT  raw response: ${JSON.stringify(data)}`);
            const rate = parseFloat(data[id]?.[target.toLowerCase()]);
            if (!rate) throw new Error(`No price for ${base} in ${target}`);
            log("INFO", `TOKEN->FIAT  rate: ${rate}`);
            return fmt("TOKEN TO FIAT", base, target, rate);
        }

        // ── 4. TOKEN → TOKEN (Crypto↔Crypto / Token↔Token / mixed) ─────────
        const baseId   = await resolveCoinId(base, apiKey);
        const targetId = await resolveCoinId(target, apiKey);
        if (!baseId)   throw new Error(`Unknown base token: ${base}`);
        if (!targetId) throw new Error(`Unknown target token: ${target}`);
        const params = new URLSearchParams({ ids: `${baseId},${targetId}`, vs_currencies: "usd", precision: "full" });
        if (isDemo) params.set("x_cg_demo_api_key", apiKey);
        const url = `${priceUrl}?${params}`;
        log("DEBUG", `TOKEN->TOKEN  GET ${url}`);
        const res  = await fetch(url, { headers });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        log("DEBUG", `TOKEN->TOKEN  raw response: ${JSON.stringify(data)}`);
        const baseUsd   = parseFloat(data[baseId]?.usd);
        const targetUsd = parseFloat(data[targetId]?.usd);
        if (!targetUsd) throw new Error("Target USD price is 0.");
        const rate    = baseUsd / targetUsd;
        const inverse = targetUsd / baseUsd;
        const note    = `${base}: $${baseUsd.toFixed(4)} | ${target}: $${targetUsd.toFixed(4)} | 1 ${target} = ${inverse.toFixed(8)} ${base}`;
        log("INFO", `TOKEN->TOKEN  rate: ${rate}`);
        return fmt("TOKEN TO TOKEN", base, target, rate, note);
    },
});

// ─── Agent ────────────────────────────────────────────────────────────────────
export const agent = new Agent({
    name: "Exchange Rate Agent",
    instructions: "You are a financial assistant. Use fiat_fetch to look up live exchange rates.",
    tools: [fiatFetchTool],
});
