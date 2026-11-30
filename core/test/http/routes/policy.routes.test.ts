import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { AuthError } from '../../../src/auth.js';
import { policyRoutes } from '../../../src/http/routes/policy.routes.js';
import type { PolicyService } from '../../../src/http/services/policy.service.js';
import { bearer, fakeAuth, jsonHeaders, serve, type Served } from './_helpers.js';

let saveOk = true;
let unlocked = false;
let writes = 0;
const policy = {
  get: () => ({}),
  update: () => { writes++; return saveOk ? { success: true } : { success: false, errors: ['nope'] }; },
  getAcrossWallets: () => ({}),
  updateAcrossWallets: () => { writes++; return { success: true }; },
} as unknown as PolicyService;
let srv: Served;

before(async () => {
  srv = await serve('/policy', policyRoutes({ auth: fakeAuth({
    requirePolicyUnlock() { if (!unlocked) throw new AuthError('POLICY_PASSWORD_REQUIRED'); },
    async unlockPolicy(_token: string, password: string) {
      if (password !== 'correct horse') throw new AuthError('CREDENTIALS_INVALID');
      unlocked = true;
      return Date.now() + 300_000;
    },
  }), policy }));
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
test('one password unlock permits both policy PUT routes', async () => {
  saveOk = true;
  assert.equal((await fetch(srv.url('/'), { method: 'PUT', headers: jsonHeaders(), body: '{}' })).status, 423);
  assert.equal((await fetch(srv.url('/across-wallets'), { method: 'PUT', headers: jsonHeaders(), body: '{}' })).status, 423);
  assert.equal(writes, 0);
  assert.equal((await fetch(srv.url('/unlock'), { method: 'POST', headers: jsonHeaders(), body: '{"password":"wrong"}' })).status, 401);
  assert.equal((await fetch(srv.url('/'), { method: 'PUT', headers: jsonHeaders(), body: '{}' })).status, 423);
  const unlock = await fetch(srv.url('/unlock'), { method: 'POST', headers: jsonHeaders(), body: '{"password":"correct horse"}' });
  assert.equal(unlock.status, 200);
  assert.equal(unlock.headers.get('Cache-Control'), 'no-store');
  assert.equal(typeof (await unlock.json()).expiresAt, 'number');
  const res = await fetch(srv.url('/'), { method: 'PUT', headers: jsonHeaders(), body: '{}' });
  assert.equal(res.status, 200);
  assert.equal((await fetch(srv.url('/across-wallets'), { method: 'PUT', headers: jsonHeaders(), body: '{}' })).status, 200);
  assert.equal(writes, 2);
});

test('no token → 401', async () => {
  assert.equal((await fetch(srv.url('/'))).status, 401);
});
