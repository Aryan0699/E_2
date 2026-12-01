import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { authRoutes } from '../../../src/http/routes/auth.routes.js';
import type { SessionSockets } from '../../../src/http/ws/session-sockets.js';
import { AGENT_TOKEN, bearer, fakeAuth, serve, type Served } from './_helpers.js';

const revoked: string[] = [];
const auth = fakeAuth({
  signUp: async (username: string) => ({ userId: 'user-1', username }),
  logIn: async () => ({ userId: 'user-1', loginToken: 'login-tok' }),
  createNonce: () => 'nonce123',
  revoke: (t: string) => revoked.push(t),
});
const sockets = { closeSession() {} } as unknown as SessionSockets;
let srv: Served;

before(async () => {
  srv = await serve('/auth', authRoutes({ auth, sockets, siweDomain: 'app.test', chainIds: [1] }));
});
after(() => srv.close());

const post = (p: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(srv.url(p), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

test('POST /signup → 201', async () => {
  assert.equal((await post('/signup', { username: 'alice', password: 'longpassword' })).status, 201);
});

test('POST /signup with short password → 400', async () => {
  assert.equal((await post('/signup', { username: 'alice', password: 'x' })).status, 400);
});

test('POST /login → 200 with loginToken', async () => {
  const res = await post('/login', { username: 'alice', password: 'whatever' });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).loginToken, 'login-tok');
});

test('GET /nonce → nonce + domain + chainIds', async () => {
  const res = await fetch(srv.url('/nonce'));
  assert.deepEqual(await res.json(), { nonce: 'nonce123', domain: 'app.test', chainIds: [1] });
});

test('POST /siwe with non-hex signature → 400', async () => {
  const res = await post('/siwe', { loginToken: 't', message: 'm', signature: 'nothex', accountType: 'eoa' });
  assert.equal(res.status, 400);
});

test('GET /me without token → 401', async () => {
  assert.equal((await fetch(srv.url('/me'))).status, 401);
});

test('GET /me with agent token → 200', async () => {
  assert.equal((await fetch(srv.url('/me'), { headers: bearer(AGENT_TOKEN) })).status, 200);
});

test('GET /me includes the username', async () => {
  const res = await fetch(srv.url('/me'), { headers: bearer() });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).username, 'alice');
});

test('POST /logout with agent token → 403/401 (user only)', async () => {
  const res = await fetch(srv.url('/logout'), { method: 'POST', headers: bearer(AGENT_TOKEN) });
  assert.ok([401, 403].includes(res.status), `got ${res.status}`);
});

test('POST /logout → 204 and revokes token', async () => {
  const res = await fetch(srv.url('/logout'), { method: 'POST', headers: bearer() });
  assert.equal(res.status, 204);
  assert.ok(revoked.length > 0);
});
