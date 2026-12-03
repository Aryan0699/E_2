import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Router } from 'express';
import type { AutopayService } from '../../../src/autopay/index.js';
import type { InputFirewall } from '../../../src/firewall/index.js';
import { createApp } from '../../../src/http/app.js';
import { RunRegistry } from '../../../src/http/services/cancel_prompt.registry.js';
import { UploadStore } from '../../../src/http/services/upload-store.js';
import { SessionSockets } from '../../../src/http/ws/session-sockets.js';
import { AGENT_TOKEN, bearer, fakeAuth, jsonHeaders, serve, silentLogger, type Served } from './_helpers.js';

let disabled: Served;
let enabled: Served;
const status = { available: true, chainId: 1, hasRpc: true, state: 'none', vault: null, hard: null, soft: null, ready: false,
  notReady: 'autopay_not_set_up', previousVaults: [], chainError: null };
const unavailable = { ...status, available: false, hasRpc: false, notReady: 'autopay_disabled' };
const requests: unknown[] = [];

function app(autopay?: AutopayService) {
  return Router().use(createApp({ auth: fakeAuth(), logger: silentLogger,
    firewall: {} as InputFirewall, sockets: new SessionSockets(), uploads: new UploadStore(),
    runs: new RunRegistry(), allowedOrigins: [], trustProxy: false, siweDomain: 'localhost', chainIds: [1],
    ...(autopay ? { autopay } : {}),
  }));
}

before(async () => {
  disabled = await serve('', app());
  enabled = await serve('', app({
    status: (actor: unknown, chainId: number) => { requests.push({ actor, chainId }); return status; },
    results: () => [],
    prepare: () => { throw new Error('not in this test'); },
  } as unknown as AutopayService));
});
after(async () => { await disabled?.close(); await enabled?.close(); });

test('the application mounts disabled Autopay status and reports unavailable without a 404', async () => {
  const response = await fetch(disabled.url('/autopay?chainId=1'), { headers: bearer() });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), unavailable);
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('disabled Autopay retains authentication, actor restrictions and query validation', async () => {
  assert.equal((await fetch(disabled.url('/autopay?chainId=1'))).status, 401);
  assert.equal((await fetch(disabled.url('/autopay?chainId=1'), { headers: bearer(AGENT_TOKEN) })).status, 403);
  assert.equal((await fetch(disabled.url('/autopay?chainId=invalid'), { headers: bearer() })).status, 400);
});

test('disabled Autopay actions and results return a feature error instead of route not found', async () => {
  for (const route of ['/autopay/results?chainId=1', '/autopay/results/a-ticket']) {
    const response = await fetch(disabled.url(route), { headers: bearer() });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'AUTOPAY_DISABLED');
  }
  for (const [route, body] of [
    ['/autopay/prepare', { chainId: 1, expiry: 2_000_000_000, minInterval: 0, recipients: [`0x${'a1'.repeat(20)}`], depositWei: '0',
      tokens: [{ token: `0x${'00'.repeat(20)}`, maxPerTx: '1', periodLimit: '1', periodDuration: 3600 }] }],
    ['/autopay/pause', { chainId: 1, paused: true }],
    ['/autopay/soft', { chainId: 1, policy: {} }],
  ] as const) {
    const response = await fetch(disabled.url(route), { method: 'POST', headers: jsonHeaders(), body: JSON.stringify(body) });
    assert.equal(response.status, 503, route);
    assert.equal((await response.json()).code, 'AUTOPAY_DISABLED');
  }
  // The v1 server-wallet routes no longer exist.
  for (const route of ['/autopay/enable', '/autopay/reveal', '/autopay/withdraw']) {
    assert.equal((await fetch(disabled.url(route), { method: 'POST', headers: jsonHeaders(), body: '{}' })).status, 404, route);
  }
});

test('available Autopay distinguishes server availability from the user not having set up a vault', async () => {
  const response = await fetch(enabled.url('/autopay?chainId=1'), { headers: bearer() });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), status);
  assert.deepEqual(requests, [{ actor: { userId: 'user-1', address: '0x1111111111111111111111111111111111111111' }, chainId: 1 }]);
  const results = await fetch(enabled.url('/autopay/results?chainId=1'), { headers: bearer() });
  assert.equal(results.status, 200);
  assert.deepEqual(await results.json(), { results: [] });
});

test('unknown routes remain 404', async () => {
  assert.equal((await fetch(disabled.url('/autopay/missing'), { headers: bearer() })).status, 404);
});
