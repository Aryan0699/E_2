import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import type { InputFirewall } from '../../../src/firewall/index.js';
import { healthRoutes } from '../../../src/http/routes/health.routes.js';
import { serve, type Served } from './_helpers.js';

let worker = 'ready';
const firewall = { health: async () => ({ worker, components: {} }) } as unknown as InputFirewall;
let srv: Served;

before(async () => {
  srv = await serve('/health', healthRoutes({ firewall }));
});
after(() => srv.close());

test('GET /live → 200 ok', async () => {
  const res = await fetch(srv.url('/live'));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { status: 'ok' });
});

test('GET /ready → 200 when worker is ready', async () => {
  worker = 'ready';
  assert.equal((await fetch(srv.url('/ready'))).status, 200);
});

test('GET /ready → 503 when worker is not ready', async () => {
  worker = 'loading';
  assert.equal((await fetch(srv.url('/ready'))).status, 503);
});
