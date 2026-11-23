import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { phonebookRoutes } from '../../../src/http/routes/phonebook.routes.js';
import type { PhonebookService } from '../../../src/http/services/phonebook.service.js';
import { bearer, fakeAuth, jsonHeaders, serve, type Served } from './_helpers.js';

const ADDR = '0x2222222222222222222222222222222222222222';
const BLOCKED_ADDR = '0x3333333333333333333333333333333333333333';
const contacts = new Map<string, string>();
const blocked = new Map<string, { blockedAddress: string; name: string }>();
const phonebook = {
  list: () => [...contacts].map(([name, address]) => ({ name, address })),
  add: (_u: string, c: { name: string; address: string }) => (contacts.set(c.name, c.address), c),
  update: (_u: string, c: { name: string; address: string }) => (contacts.set(c.name, c.address), c),
  remove: (_u: string, name: string) => contacts.delete(name),
  listBlocked: () => [...blocked.values()],
  block: (_u: string, _w: string, b: { blockedAddress: string; name?: string }) => {
    const entry = { blockedAddress: b.blockedAddress, name: b.name ?? '' };
    blocked.set(b.blockedAddress, entry);
    return entry;
  },
  unblock: (_u: string, _w: string, addr: string) => {
    blocked.delete(addr);
  },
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

test('POST /blocked → 201', async () => {
  const res = await send('POST', '/blocked', { blockedAddress: BLOCKED_ADDR, name: 'scam' });
  assert.equal(res.status, 201);
  const data = await res.json();
  assert.equal(data.blocked.blockedAddress, BLOCKED_ADDR);
  assert.equal(data.blocked.name, 'scam');
});

test('POST /blocked with invalid address → 400', async () => {
  const res = await send('POST', '/blocked', { blockedAddress: 'not-an-address' });
  assert.equal(res.status, 400);
});

test('GET /blocked → 200 lists blocked contacts', async () => {
  const res = await fetch(srv.url('/blocked'), { headers: bearer() });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(Array.isArray(data.blocked));
  assert.equal(data.blocked.length, 1);
  assert.equal(data.blocked[0].blockedAddress, BLOCKED_ADDR);
});

test('DELETE /blocked → 204', async () => {
  const res = await send('DELETE', '/blocked', { blockedAddress: BLOCKED_ADDR });
  assert.equal(res.status, 204);
  const listRes = await fetch(srv.url('/blocked'), { headers: bearer() });
  const data = await listRes.json();
  assert.equal(data.blocked.length, 0);
});

test('no token → 401', async () => {
  assert.equal((await fetch(srv.url('/'))).status, 401);
});
