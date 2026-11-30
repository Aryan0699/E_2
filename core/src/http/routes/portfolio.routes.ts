import { Router } from 'express';
import { erc20Abi, formatUnits, type Address } from 'viem';
import { z } from 'zod';
import type { Auth } from '../../auth.js';
import { authenticate } from '../middleware/authenticate.js';
import { TOKENS } from '../../mcp/mcp_tools/lookup_token.js';
import { getPublicClient } from '../../mcp/mcp_tools/read_chain_tool/src/clients/viem-client.js';
import { fetchExchangeRate } from '../../mcp/mcp_tools/fiat_exchange_rate.js';

/** One asset the signed-in wallet holds on its chain. Amounts are base-unit strings. */
export interface Holding {
  readonly symbol: string;
  readonly name: string;
  /** Null for the chain's native coin. */
  readonly address: string | null;
  readonly decimals: number;
  readonly balance: string;
  readonly formatted: string;
  readonly usdPrice: number | null;
  readonly usdValue: number | null;
}

export interface Portfolio {
  readonly chainId: number;
  readonly address: string;
  readonly holdings: readonly Holding[];
  readonly totalUsd: number | null;
  /** Testnet coins have no market price; they are valued at the matching mainnet price. */
  readonly priceNote: string | null;
}

/** Dollar-pegged stablecoins are valued at $1 without a price lookup. */
const STABLECOINS = new Set(['USDC', 'USDT', 'DAI']);
const MAINNETS = new Set([1, 10, 137, 8453, 42161]);
const PRICE_TTL_MS = 60_000;

export interface PortfolioDeps {
  readonly auth: Auth;
  /** Balance reads; on-chain through viem by default. */
  readonly balances?: (chainId: number, address: Address, tokens: readonly Address[]) => Promise<{ native: bigint; tokens: (bigint | null)[] }>;
  /** USD price for a symbol, or null when unavailable; CoinGecko by default. */
  readonly price?: (symbol: string) => Promise<number | null>;
}

async function chainBalances(chainId: number, address: Address, tokens: readonly Address[]) {
  const client = getPublicClient(chainId);
  const [native, ...tokenBalances] = await Promise.all([
    client.getBalance({ address }),
    ...tokens.map((token) => client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [address] })
      .catch(() => null)),
  ]);
  return { native: native as bigint, tokens: tokenBalances as (bigint | null)[] };
}

const priceCache = new Map<string, { at: number; value: number | null }>();
async function coingeckoPrice(symbol: string): Promise<number | null> {
  const cached = priceCache.get(symbol);
  if (cached && Date.now() - cached.at < PRICE_TTL_MS) return cached.value;
  let value: number | null = null;
  try {
    const text = await fetchExchangeRate(symbol, 'USD');
    const raw = /Raw Float:\s*([0-9.eE+-]+)/.exec(text)?.[1];
    const parsed = raw === undefined ? NaN : Number(raw);
    value = Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    value = null; // No key, rate limit or unknown symbol: show balances without a value.
  }
  priceCache.set(symbol, { at: Date.now(), value });
  return value;
}

/** Short decimal string: up to 6 decimals, trailing zeros dropped. */
function short(raw: bigint, decimals: number): string {
  const [whole, fraction = ''] = formatUnits(raw, decimals).split('.');
  const trimmed = fraction.slice(0, 6).replace(/0+$/, '');
  return trimmed ? `${whole}.${trimmed}` : whole!;
}

/**
 * GET /wallet/portfolio: the signed-in wallet's native coin and the registry tokens it holds on
 * its signed-in chain, with USD values. Read-only; the wallet and chain come from the session.
 */
export function portfolioRoutes(deps: PortfolioDeps): Router {
  const router = Router();
  const balances = deps.balances ?? chainBalances;
  const price = deps.price ?? coingeckoPrice;

  router.get('/portfolio', authenticate(deps.auth, ['user']), async (req, res, next) => {
    try {
      z.strictObject({}).parse(req.query);
      const { address, chainId } = req.auth!.session;
      const listed = TOKENS.filter((token) => token.chainId === chainId);
      const read = await balances(chainId, address as Address, listed.map((token) => token.address as Address));
      const nativeSymbol = 'ETH';
      const candidates = [
        { symbol: nativeSymbol, name: 'Ether', address: null, decimals: 18, balance: read.native },
        ...listed.flatMap((token, index) => {
          const balance = read.tokens[index];
          return balance && balance > 0n
            ? [{ symbol: token.symbol, name: token.name, address: token.address, decimals: token.decimals, balance }]
            : [];
        }),
      ];
      const holdings: Holding[] = await Promise.all(candidates.map(async (item) => {
        const symbol = item.symbol === 'WETH' ? 'ETH' : item.symbol;
        const usdPrice = STABLECOINS.has(symbol) ? 1 : await price(symbol);
        const amount = Number(formatUnits(item.balance, item.decimals));
        return {
          symbol: item.symbol, name: item.name, address: item.address, decimals: item.decimals,
          balance: item.balance.toString(), formatted: short(item.balance, item.decimals),
          usdPrice, usdValue: usdPrice === null ? null : amount * usdPrice,
        };
      }));
      const valued = holdings.filter((holding) => holding.usdValue !== null);
      res.set('Cache-Control', 'no-store');
      res.json({
        chainId, address,
        holdings: holdings.sort((a, b) => (b.usdValue ?? -1) - (a.usdValue ?? -1)),
        totalUsd: valued.length ? valued.reduce((sum, holding) => sum + holding.usdValue!, 0) : null,
        priceNote: MAINNETS.has(chainId) ? null : 'Testnet balances are valued at mainnet prices; stablecoins at $1.',
      } satisfies Portfolio);
    } catch (error) {
      next(error);
    }
  });
  return router;
}
