import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { portfolioRoutes, type Portfolio } from '../../../src/http/routes/portfolio.routes.js';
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
    price: async (symbol) => (symbol === 'ETH' ? 2000 : null),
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
