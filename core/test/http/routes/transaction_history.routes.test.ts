import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { transactionHistoryRoutes } from '../../../src/http/routes/transaction_history.routes.js';
import type { TransactionHistoryRepository } from '../../../src/repositories/transaction-history.repository.js';
import { bearer, fakeAuth, serve, type Served } from './_helpers.js';

let lastQuery: Record<string, unknown> = {};
const transactions = {
  listForUser: (q: Record<string, unknown>) => ((lastQuery = q), []),
  deleteForUser: (userId: string, ticketId: string) => (lastQuery = { userId, ticketId },
    ticketId === 'done' ? 'deleted' : ticketId === 'live' ? 'active' : 'not_found'),
} as unknown as TransactionHistoryRepository;
let srv: Served;

before(async () => {
  srv = await serve('/chat/transactions', transactionHistoryRoutes({ auth: fakeAuth(), transactions }));
});
after(() => srv.close());

const get = (p: string) => fetch(srv.url(p), { headers: bearer() });

test('GET / → 200, default limit 50, userId from login', async () => {
  const res = await get('/');
  assert.equal(res.status, 200);
  assert.equal(lastQuery['limit'], 50);
  assert.equal(lastQuery['userId'], 'user-1');
});

test('GET ?sessionId&timestamp → filters passed through', async () => {
  await get('/?sessionId=abc&timestamp=123');
  assert.equal(lastQuery['sessionId'], 'abc');
  assert.equal(lastQuery['timestamp'], 123);
});

test('GET ?limit=500 → 400', async () => {
  assert.equal((await get('/?limit=500')).status, 400);
});

test('GET ?userId=x → 400 (unknown param)', async () => {
  assert.equal((await get('/?userId=x')).status, 400);
});

test('no token → 401', async () => {
  assert.equal((await fetch(srv.url('/'))).status, 401);
});


test('DELETE /:ticketId → 204 for a finished ticket, 409 while in progress, 404 otherwise', async () => {
  const del = (p: string, headers = bearer()) => fetch(srv.url(p), { method: 'DELETE', headers });
  assert.equal((await del('/done')).status, 204);
  assert.deepEqual(lastQuery, { userId: 'user-1', ticketId: 'done' });
  assert.equal((await del('/live')).status, 409);
  assert.equal((await del('/other')).status, 404);
  assert.equal((await del('/bad%20id')).status, 400);
  assert.equal((await fetch(srv.url('/done'), { method: 'DELETE' })).status, 401);
});
