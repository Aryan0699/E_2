import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { phonebookRoutes } from '../../../src/http/routes/phonebook.routes.js';
import type { PhonebookService } from '../../../src/http/services/phonebook.service.js';
import { bearer, fakeAuth, jsonHeaders, serve, type Served } from './_helpers.js';

const ADDR = '0x2222222222222222222222222222222222222222';
const contacts = new Map<string, string>();
const phonebook = {
  list: () => [...contacts].map(([name, address]) => ({ name, address })),
  add: (_u: string, c: { name: string; address: string }) => (contacts.set(c.name, c.address), c),
  update: (_u: string, c: { name: string; address: string }) => (contacts.set(c.name, c.address), c),
  remove: (_u: string, name: string) => contacts.delete(name),
} as unknown as PhonebookService;
let srv: Served;

before(async () => {
  srv = await serve('/phonebook', phonebookRoutes({ auth: fakeAuth(), phonebook }));
});
after(() => srv.close());

const send = (method: string, p: string, body: unknown) =>
  fetch(srv.url(p), { method, headers: jsonHeaders(), body: JSON.stringify(body) });

test('POST /add → 201', async () => {
  assert.equal((await send('POST', '/add', { name: 'bob', address: ADDR })).status, 201);
});

test('POST /add with bad address → 400', async () => {
  assert.equal((await send('POST', '/add', { name: 'bob', address: 'nope' })).status, 400);
});

test('GET / → 200 lists contacts', async () => {
  const res = await fetch(srv.url('/'), { headers: bearer() });
  assert.equal(res.status, 200);
  assert.ok(Array.isArray((await res.json()).contacts));
});

test('PUT /update → 200', async () => {
  assert.equal((await send('PUT', '/update', { name: 'bob', address: ADDR })).status, 200);
});

test('DELETE /delete → 204', async () => {
  assert.equal((await send('DELETE', '/delete', { name: 'bob' })).status, 204);
});

test('no token → 401', async () => {
  assert.equal((await fetch(srv.url('/'))).status, 401);
});
