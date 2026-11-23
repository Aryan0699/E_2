import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { deleteChatHistoryRoutes } from '../../../src/http/routes/delete_chat_history.routes.js';
import type { RunRegistry } from '../../../src/http/services/cancel_prompt.registry.js';
import type { ChatHistoryRepository } from '../../../src/repositories/chat-history.repository.js';
import { bearer, fakeAuth, serve, type Served } from './_helpers.js';

const deleted = { messages: 2, runs: 1, steps: 0, transactions: 0 };
const history = {
  deleteSession: ({ sessionId }: { sessionId: string }) =>
    sessionId === 'missing' ? { kind: 'not_found' } : { kind: 'deleted', deleted },
} as unknown as ChatHistoryRepository;
const runs = { listActive: () => [{ runId: 'r1', sessionId: 'busy' }] } as unknown as RunRegistry;
let srv: Served;

before(async () => {
  srv = await serve('/chat/sessions', deleteChatHistoryRoutes({ auth: fakeAuth(), history, runs }));
});
after(() => srv.close());

const del = (p: string) => fetch(srv.url(p), { method: 'DELETE', headers: bearer() });

test('DELETE /:sessionId → 200 with counts', async () => {
  const res = await del('/s1');
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).deleted, deleted);
});

test('DELETE ?transactions=true → includeTransactions true', async () => {
  const res = await del('/s1?transactions=true');
  assert.equal((await res.json()).includeTransactions, true);
});

test('DELETE ?transactions=yes → 400', async () => {
  assert.equal((await del('/s1?transactions=yes')).status, 400);
});

test('DELETE while a run is active → 409', async () => {
  assert.equal((await del('/busy')).status, 409);
});

test('DELETE unknown session → 404', async () => {
  assert.equal((await del('/missing')).status, 404);
});

test('no token → 401', async () => {
  assert.equal((await fetch(srv.url('/s1'), { method: 'DELETE' })).status, 401);
});
