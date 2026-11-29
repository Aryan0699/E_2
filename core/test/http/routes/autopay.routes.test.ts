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
const status = { enabled: false, chainId: 1, address: null, hasPassphrase: false,
  budgetWei: null, spentWei: null, remainingWei: null, maxTxWei: null, expiresAt: null };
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
    enable: () => ({ status: { ...status, enabled: true }, sessionId: 'test-session' }),
  } as unknown as AutopayService));
});
after(async () => { await disabled?.close(); await enabled?.close(); });

test('the application mounts disabled Autopay status and reports unavailable without a 404', async () => {
  const response = await fetch(disabled.url('/autopay?chainId=1'), { headers: bearer() });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ...status, available: false });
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
  const response = await fetch(disabled.url('/autopay/enable'), { method: 'POST', headers: jsonHeaders(),
    body: JSON.stringify({ chainId: 1, passphrase: 'testing-passphrase', budgetWei: '10', maxTxWei: '1', durationMs: 60_000 }) });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, 'AUTOPAY_DISABLED');
});

test('available Autopay distinguishes server availability from a user session being off', async () => {
  const response = await fetch(enabled.url('/autopay?chainId=1'), { headers: bearer() });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ...status, available: true });
  assert.deepEqual(requests, [{ actor: { userId: 'user-1', authSessionId: 'sess-1', address: '0x1111111111111111111111111111111111111111' }, chainId: 1 }]);
  const results = await fetch(enabled.url('/autopay/results?chainId=1'), { headers: bearer() });
  assert.equal(results.status, 200);
  assert.deepEqual(await results.json(), { results: [] });
});

test('unknown routes remain 404', async () => {
  assert.equal((await fetch(disabled.url('/autopay/missing'), { headers: bearer() })).status, 404);
});
