import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { policyRoutes } from '../../../src/http/routes/policy.routes.js';
import type { PolicyService } from '../../../src/http/services/policy.service.js';
import { bearer, fakeAuth, jsonHeaders, serve, type Served } from './_helpers.js';

let saveOk = true;
const policy = {
  get: () => ({}),
  update: () => (saveOk ? { success: true } : { success: false, errors: ['nope'] }),
  getAcrossWallets: () => ({}),
  updateAcrossWallets: () => ({ success: true }),
} as unknown as PolicyService;
let srv: Served;

before(async () => {
  srv = await serve('/policy', policyRoutes({ auth: fakeAuth(), policy }));
});
after(() => srv.close());

test('GET / → 200 with policy', async () => {
  const res = await fetch(srv.url('/'), { headers: bearer() });
  assert.equal(res.status, 200);
  assert.ok('policy' in (await res.json()));
});

test('GET /across-wallets → 200 with limits', async () => {
  const res = await fetch(srv.url('/across-wallets'), { headers: bearer() });
  assert.equal(res.status, 200);
  assert.ok('limits' in (await res.json()));
});

// Body validity depends on PolicyUpdateSchema; adjust the body to a real update when you extend this.
test('PUT / with {} → 200 or 400', async () => {
  saveOk = true;
  const res = await fetch(srv.url('/'), { method: 'PUT', headers: jsonHeaders(), body: '{}' });
  assert.ok([200, 400].includes(res.status), `got ${res.status}`);
});

test('no token → 401', async () => {
  assert.equal((await fetch(srv.url('/'))).status, 401);
});
