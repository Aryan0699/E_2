import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, setConfig } from '../../src/config/env.js';
import { fetchExchangeRate } from '../../src/mcp/mcp_tools/fiat_exchange_rate.js';

const realFetch = globalThis.fetch;
const originalKey = process.env['FIAT_FETCH'];
const originalUrl = process.env['FIAT_FETCH_URL'];

function applyEnv(overrides: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  setConfig(loadConfig({
    LOG_LEVEL: 'fatal',
    FIREWALL_AUTO_DOWNLOAD_MODEL: 'false',
    ...overrides,
  }));
}

beforeEach(() => {
  delete process.env['FIAT_FETCH'];
  delete process.env['FIAT_FETCH_URL'];
  setConfig(loadConfig({ LOG_LEVEL: 'fatal', FIREWALL_AUTO_DOWNLOAD_MODEL: 'false' }));
});

afterEach(() => {
  globalThis.fetch = realFetch;
  if (originalKey === undefined) delete process.env['FIAT_FETCH'];
  else process.env['FIAT_FETCH'] = originalKey;
  if (originalUrl === undefined) delete process.env['FIAT_FETCH_URL'];
  else process.env['FIAT_FETCH_URL'] = originalUrl;
  setConfig(null);
});

test('defaults to CoinGecko when FIAT_FETCH_URL is unset', async () => {
  applyEnv({ FIAT_FETCH: 'CG-demo-key' });
  const calls: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ ethereum: { usd: 2500 } }), { status: 200 });
  }) as typeof fetch;

  const out = await fetchExchangeRate('ETH', 'USD');
  assert.match(out, /2500\.00000000 USD/);
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.startsWith('https://api.coingecko.com/api/v3/simple/price'));
});

test('uses CoinPaprika when FIAT_FETCH_URL points to CoinPaprika without requiring FIAT_FETCH', async () => {
  applyEnv({ FIAT_FETCH_URL: 'https://api.coinpaprika.com/v1/' });
  const calls: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    const u = String(url);
    calls.push(u);
    if (u.endsWith('/tickers/eth-ethereum?quotes=USD')) {
      return new Response(JSON.stringify({ id: 'eth-ethereum', quotes: { USD: { price: 2400 } } }), { status: 200 });
    }
    if (u.endsWith('/tickers/btc-bitcoin?quotes=USD%2CEUR')) {
      return new Response(JSON.stringify({ id: 'btc-bitcoin', quotes: { USD: { price: 100000 }, EUR: { price: 90000 } } }), { status: 200 });
    }
    if (u.endsWith('/tickers/btc-bitcoin?quotes=USD')) {
      return new Response(JSON.stringify({ id: 'btc-bitcoin', quotes: { USD: { price: 96000 } } }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  const ethUsd = await fetchExchangeRate('ETH', 'USD');
  assert.match(ethUsd, /2400\.00000000 USD/);

  const usdEth = await fetchExchangeRate('USD', 'ETH');
  assert.match(usdEth, /0\.00041667 ETH/);

  const ethBtc = await fetchExchangeRate('ETH', 'BTC');
  assert.match(ethBtc, /0\.02500000 BTC/);

  const usdEur = await fetchExchangeRate('USD', 'EUR');
  assert.match(usdEur, /0\.90000000 EUR/);

  assert.ok(calls.every((u) => u.startsWith('https://api.coinpaprika.com/v1/')));
});

test('uses custom CoinGecko-compatible base URL when FIAT_FETCH_URL is set to another host', async () => {
  applyEnv({ FIAT_FETCH_URL: 'https://prices.example.com/api/v3/' });
  const calls: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    calls.push(String(url));
    return new Response(JSON.stringify({ ethereum: { usd: 2100 } }), { status: 200 });
  }) as typeof fetch;

  const out = await fetchExchangeRate('ETH', 'USD');
  assert.match(out, /2100\.00000000 USD/);
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.startsWith('https://prices.example.com/api/v3/simple/price'));
});
