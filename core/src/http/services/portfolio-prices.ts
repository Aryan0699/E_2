import { getConfig } from '../../config/env.js';

const PRICE_TTL_MS = 10 * 60_000;
const STABLECOINS = new Set(['USDC', 'USDT', 'DAI']);
const COIN_IDS = new Map([
  ['ETH', 'eth-ethereum'],
  ['WETH', 'eth-ethereum'],
  ['LINK', 'link-chainlink'],
  ['WBTC', 'wbtc-wrapped-bitcoin'],
  ['UNI', 'uni-uniswap'],
  ['AAVE', 'aave-new'],
]);

async function fetchUsdPrice(id: string): Promise<number | null> {
  const { coinPaprikaApiBaseUrl, httpTimeoutMs } = getConfig().tools;
  if (!coinPaprikaApiBaseUrl) return null;
  const url = new URL(coinPaprikaApiBaseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/tickers/${encodeURIComponent(id)}`;
  url.search = '?quotes=USD';
  url.hash = '';
  const response = await fetch(url.toString(), {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(httpTimeoutMs),
  });
  if (!response.ok) return null;
  const ticker = await response.json() as { id?: unknown; quotes?: { USD?: { price?: unknown } } } | null;
  const price = ticker?.quotes?.USD?.price;
  return ticker?.id === id && typeof price === 'number' && Number.isFinite(price) && price > 0 ? price : null;
}

export function createPortfolioPrices(fetchPrice = fetchUsdPrice, now = Date.now) {
  const cache = new Map<string, { expires: number; value: number | null }>();
  const pending = new Map<string, Promise<number | null>>();

  async function priceFor(id: string): Promise<number | null> {
    const cached = cache.get(id);
    if (cached && cached.expires > now()) return cached.value;
    const inFlight = pending.get(id);
    if (inFlight) return inFlight;

    const request = Promise.resolve()
      .then(() => fetchPrice(id))
      .catch(() => null)
      .then((value) => {
        cache.set(id, { expires: now() + PRICE_TTL_MS, value });
        pending.delete(id);
        return value;
      });
    pending.set(id, request);
    return request;
  }

  return async (symbols: readonly string[]): Promise<ReadonlyMap<string, number | null>> => {
    const quotes = await Promise.all([...new Set(symbols)].map(async (symbol) => {
      if (STABLECOINS.has(symbol)) return [symbol, 1] as const;
      const id = COIN_IDS.get(symbol);
      return [symbol, id ? await priceFor(id) : null] as const;
    }));
    return new Map(quotes);
  };
}
