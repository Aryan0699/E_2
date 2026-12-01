import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { loadConfig, setConfig } from '../../../src/config/env.js';
import { portfolioRoutes, type Portfolio } from '../../../src/http/routes/portfolio.routes.js';
import { createPortfolioPrices } from '../../../src/http/services/portfolio-prices.js';
import { bearer, fakeAuth, serve, session, type Served } from './_helpers.js';

let asked: { chainId: number; address: string; tokens: readonly string[] } | undefined;
let srv: Served;
before(async () => {
  srv = await serve('/wallet', portfolioRoutes({
    auth: fakeAuth(),
    balances: async (chainId, address, tokens) => {
      asked = { chainId, address, tokens };
      // 1.5 ETH and, for the first registry token, 25 units of a 6-decimal token; the rest empty.
      return { native: 1_500_000_000_000_000_000n, tokens: tokens.map((_, i) => (i === 0 ? 25_000_000n : 0n)) };
    },
    prices: createPortfolioPrices(async (id) => id === 'eth-ethereum' ? 2000 : null),
  }));
});
after(() => srv.close());

test('portfolio reads the session wallet and values ETH by price and stablecoins at $1', async () => {
  const res = await fetch(srv.url('/portfolio'), { headers: bearer() });
  assert.equal(res.status, 200);
  const body = await res.json() as Portfolio;
  assert.equal(asked?.address, session.address);
  assert.equal(asked?.chainId, session.chainId);
  const eth = body.holdings.find((h) => h.symbol === 'ETH')!;
  assert.equal(eth.formatted, '1.5');
  assert.equal(eth.usdValue, 3000);
  // Zero balances are left out; only ETH and the first token remain.
  assert.equal(body.holdings.length, 2);
  assert.equal(body.totalUsd !== null && body.totalUsd >= 3000, true);
});

test('portfolio needs a signed-in user and takes no query', async () => {
  assert.equal((await fetch(srv.url('/portfolio'))).status, 401);
  assert.equal((await fetch(srv.url('/portfolio?address=0x0'), { headers: bearer() })).status, 400);
});

test('portfolio prices fetch only requested assets, share ETH with WETH, and expire after ten minutes', async () => {
  let now = 0;
  const calls: string[] = [];
  const prices = createPortfolioPrices(async (id) => {
    calls.push(id);
    return id === 'eth-ethereum' ? 2400 : 16;
  }, () => now);

  const [first, overlap] = await Promise.all([prices(['USDC', 'ETH', 'WETH', 'LINK', 'UNKNOWN']), prices(['WETH', 'LINK'])]);
  assert.equal(first.get('USDC'), 1);
  assert.equal(first.get('ETH'), 2400);
  assert.equal(first.get('UNKNOWN'), null);
  assert.equal(overlap.get('WETH'), 2400);
  assert.equal(overlap.get('LINK'), 16);
  assert.deepEqual(calls, ['eth-ethereum', 'link-chainlink']);
  now = 599_999;
  await prices(['LINK']);
  assert.equal(calls.length, 2);
  now = 600_000;
  await prices(['LINK']);
  assert.deepEqual(calls, ['eth-ethereum', 'link-chainlink', 'link-chainlink']);
});

test('an unavailable quote is cached to avoid retrying CoinPaprika on every page visit', async () => {
  let calls = 0;
  const prices = createPortfolioPrices(async () => { calls++; throw new Error('rate limited'); });
  assert.equal((await prices(['ETH'])).get('ETH'), null);
  assert.equal((await prices(['WETH'])).get('WETH'), null);
  assert.equal(calls, 1);
});

test('CoinPaprika uses keyless USD tickers and preserves available quotes when another fails', async (t) => {
  setConfig(loadConfig({ COINPAPRIKA_API_BASE_URL: 'https://quotes.example.test/api/v1/' }));
  t.after(() => setConfig(null));
  const fetchMock = t.mock.method(globalThis, 'fetch', async (input: string, options?: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.host, 'quotes.example.test');
    assert.equal(url.search, '?quotes=USD');
    assert.deepEqual([...new Headers(options?.headers)], [['accept', 'application/json']]);
    if (url.pathname === '/api/v1/tickers/link-chainlink') return new Response(null, { status: 429 });
    assert.equal(url.pathname, '/api/v1/tickers/eth-ethereum');
    return Response.json({ id: 'eth-ethereum', quotes: { USD: { price: 2400 } } });
  });
  const prices = createPortfolioPrices();
  assert.deepEqual(await prices(['ETH', 'WETH', 'LINK', 'USDC']), new Map([
    ['ETH', 2400], ['WETH', 2400], ['LINK', null], ['USDC', 1],
  ]));
  assert.equal(fetchMock.mock.callCount(), 2);
});

test('a blank portfolio API URL skips network calls and keeps stablecoin valuation', async (t) => {
  setConfig(loadConfig({ COINPAPRIKA_API_BASE_URL: '' }));
  t.after(() => setConfig(null));
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 500 }));

  assert.deepEqual(await createPortfolioPrices()(['ETH', 'USDC']), new Map([['ETH', null], ['USDC', 1]]));
  assert.equal(fetchMock.mock.callCount(), 0);
});
