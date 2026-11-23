import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { cancelPromptRoutes } from '../../../src/http/routes/cancel_prompt.routes.js';
import type { RunRegistry } from '../../../src/http/services/cancel_prompt.registry.js';
import { bearer, fakeAuth, jsonHeaders, serve, type Served } from './_helpers.js';

const runs = {
  listActive: () => [{ runId: 'run-1', sessionId: 's1', status: 'running' }],
  get: (runId: string) => (runId === 'run-1' ? { runId, status: 'running' } : undefined),
  stop: (runId: string) =>
    runId === 'run-1'
      ? { kind: 'stopping' }
      : runId === 'done'
        ? { kind: 'finished', finalStatus: 'completed' }
        : { kind: 'not_found' },
} as unknown as RunRegistry;
let srv: Served;

before(async () => {
  srv = await serve('/chat/runs', cancelPromptRoutes({ auth: fakeAuth(), runs }));
});
after(() => srv.close());

const stop = (runId: string, body = '{}') =>
  fetch(srv.url(`/${runId}/stop`), { method: 'POST', headers: jsonHeaders(), body });

test('GET /active → 200 with runs', async () => {
  const res = await fetch(srv.url('/active'), { headers: bearer() });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).runs.length, 1);
});

test('GET /:runId → 200 for own run', async () => {
  assert.equal((await fetch(srv.url('/run-1'), { headers: bearer() })).status, 200);
});

test('GET /:runId unknown → 404', async () => {
  assert.equal((await fetch(srv.url('/nope'), { headers: bearer() })).status, 404);
});

test('POST /:runId/stop → 202', async () => {
  assert.equal((await stop('run-1')).status, 202);
});

test('POST /:runId/stop on finished run → 409', async () => {
  assert.equal((await stop('done')).status, 409);
});

test('POST /:runId/stop with unknown body field → 400', async () => {
  assert.equal((await stop('run-1', '{"foo":1}')).status, 400);
});

test('no token → 401', async () => {
  assert.equal((await fetch(srv.url('/active'))).status, 401);
});
