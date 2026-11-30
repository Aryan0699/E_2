import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPublicClient, custom } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { mainnet } from 'viem/chains';
import { createSiweMessage } from 'viem/siwe';
import { Auth, toResolutionContext } from '../src/auth.js';

const DOMAIN = 'app.example.com';
// EOA signatures verify offline; any RPC call here would mean something is wrong.
const client = createPublicClient({ chain: mainnet, transport: custom({ request: async () => { throw new Error('no rpc'); } }) });

async function setup() {
  let now = Date.parse('2026-11-15T10:00:00Z');
  const auth = new Auth({ domain: DOMAIN, chainIds: [1], client, now: () => now });
  const wallet = privateKeyToAccount(generatePrivateKey());
  const { userId } = await auth.signUp('Alice', 'correct horse');
  const login = async () => (await auth.logIn('alice', 'correct horse')).loginToken;
  const message = (nonce: string, over: Partial<Parameters<typeof createSiweMessage>[0]> = {}) =>
    createSiweMessage({
      domain: DOMAIN,
      address: wallet.address,
      uri: `https://${DOMAIN}`,
      version: '1',
      chainId: 1,
      nonce,
      issuedAt: new Date(now),
      ...over,
    });
  const signIn = async (over = {}) => {
    const msg = message(auth.createNonce(), over);
    return auth.signIn(await login(), msg, await wallet.signMessage({ message: msg }), 'eoa');
  };
  return { auth, wallet, userId, login, message, signIn, advance: (ms: number) => (now += ms) };
}

async function rejectsWith(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (e: { code?: string }) => e.code === code);
}

test('wallet sign-in yields a user session usable by the resolver', async () => {
  const { auth, wallet, userId, signIn } = await setup();
  const session = auth.authenticate(await signIn(), ['user']);
  assert.equal(session.address, wallet.address.toLowerCase());
  assert.equal(session.actor, 'user');
  assert.equal(session.userId, userId); // the id made at sign-up, not the wallet
  assert.equal(auth.authenticate(await signIn(), ['user']).userId, session.userId); // stable across logins
  assert.deepEqual(toResolutionContext(session, 'USER'), {
    userId: session.userId,
    sessionId: session.authSessionId,
    chainId: 1,
    source: 'USER',
    account: { type: 'eoa', address: wallet.address.toLowerCase() },
  });
});

test('policy password unlock lasts five minutes per session and saves do not extend it', async () => {
  const { auth, signIn, advance } = await setup();
  const firstToken = await signIn();
  const first = auth.authenticate(firstToken, ['user']);
  const second = auth.authenticate(await signIn(), ['user']);
  assert.throws(() => auth.requirePolicyUnlock(first), { code: 'POLICY_PASSWORD_REQUIRED' });
  await rejectsWith(auth.unlockPolicy(firstToken, 'wrong password'), 'CREDENTIALS_INVALID');
  const expiresAt = await auth.unlockPolicy(firstToken, 'correct horse');
  assert.equal(expiresAt, Date.parse('2026-11-15T10:05:00Z'));
  auth.requirePolicyUnlock(first);
  assert.throws(() => auth.requirePolicyUnlock(second), { code: 'POLICY_PASSWORD_REQUIRED' });
  advance(4 * 60_000);
  auth.requirePolicyUnlock(first); // A policy save does not renew the window.
  advance(60_000);
  assert.throws(() => auth.requirePolicyUnlock(first), { code: 'POLICY_PASSWORD_REQUIRED' });
  await auth.unlockPolicy(firstToken, 'correct horse');
  auth.requirePolicyUnlock(first);
  auth.revoke(firstToken);
  assert.throws(() => auth.requirePolicyUnlock(first), { code: 'POLICY_PASSWORD_REQUIRED' });
});

test('policy unlock uses the login password lockout', async () => {
  const { auth, signIn } = await setup();
  const token = await signIn();
  await rejectsWith(auth.unlockPolicy(token, 'wrong'), 'CREDENTIALS_INVALID');
  await rejectsWith(auth.unlockPolicy(token, 'wrong'), 'CREDENTIALS_INVALID');
  await rejectsWith(auth.unlockPolicy(token, 'wrong'), 'ACCOUNT_LOCKED');
  await rejectsWith(auth.unlockPolicy(token, 'correct horse'), 'ACCOUNT_LOCKED');
});

test('a nonce works once', async () => {
  const { auth, wallet, login, message } = await setup();
  const msg = message(auth.createNonce());
  const signature = await wallet.signMessage({ message: msg });
  await auth.signIn(await login(), msg, signature, 'eoa');
  await rejectsWith(auth.signIn(await login(), msg, signature, 'eoa'), 'NONCE_INVALID');
  await rejectsWith(auth.signIn(await login(), message('unknownnonce123'), signature, 'eoa'), 'NONCE_INVALID');
});

test('rejects wrong signer, domain and chain', async () => {
  const { auth, login, message, signIn } = await setup();
  const other = privateKeyToAccount(generatePrivateKey());
  const msg = message(auth.createNonce());
  await rejectsWith(auth.signIn(await login(), msg, await other.signMessage({ message: msg }), 'eoa'), 'SIGNATURE_INVALID');
  await rejectsWith(signIn({ domain: 'evil.example.com' }), 'SIGNATURE_INVALID');
  await rejectsWith(signIn({ chainId: 137 }), 'CHAIN_NOT_ALLOWED');
});

test('agent token can prepare but not approve, and dies with the session', async () => {
  const { auth, signIn } = await setup();
  const userToken = await signIn();
  const agentToken = auth.issueAgentToken(userToken);

  const agent = auth.authenticate(agentToken, ['user', 'agent']);
  assert.equal(agent.actor, 'agent');
  assert.throws(() => auth.authenticate(agentToken, ['user']), { code: 'ACTOR_NOT_ALLOWED' });
  assert.throws(() => auth.issueAgentToken(agentToken), { code: 'ACTOR_NOT_ALLOWED' });

  assert.throws(() => auth.revoke(agentToken), { code: 'ACTOR_NOT_ALLOWED' });
  assert.throws(() => auth.revoke(agent.authSessionId), { code: 'TOKEN_INVALID' });
  auth.revoke(userToken);
  assert.throws(() => auth.authenticate(userToken, ['user']), { code: 'TOKEN_INVALID' });
  assert.throws(() => auth.authenticate(agentToken, ['agent']), { code: 'TOKEN_INVALID' });
});

test('withAuth runs the step only for allowed actors, with the verified session', async () => {
  const { auth, wallet, signIn } = await setup();
  const userToken = await signIn();
  const agentToken = auth.issueAgentToken(userToken);
  const approve = auth.withAuth(['user'], (session, id: string) => `${session.address}:${id}`);

  assert.equal(approve(userToken, 'tx1'), `${wallet.address.toLowerCase()}:tx1`);
  assert.throws(() => approve(agentToken, 'tx1'), { code: 'ACTOR_NOT_ALLOWED' });
  assert.throws(() => approve('made-up', 'tx1'), { code: 'TOKEN_INVALID' });
});

test('tokens expire', async () => {
  const { auth, signIn, advance } = await setup();
  const userToken = await signIn();
  const agentToken = auth.issueAgentToken(userToken);
  advance(10 * 60_000);
  assert.throws(() => auth.authenticate(agentToken, ['agent']), { code: 'TOKEN_EXPIRED' });
  auth.authenticate(userToken, ['user']);
  advance(5 * 60_000);
  assert.throws(() => auth.authenticate(userToken, ['user']), { code: 'TOKEN_EXPIRED' });
  assert.throws(() => auth.authenticate('made-up', ['user']), { code: 'TOKEN_INVALID' });
});

test('sign-up, then password login gives the user id; bad credentials and duplicate names fail', async () => {
  const { auth, userId } = await setup();
  assert.match(userId, /^[0-9a-f-]{36}$/);
  await rejectsWith(auth.signUp('ALICE', 'whatever1'), 'USERNAME_TAKEN');
  const login = await auth.logIn(' Alice ', 'correct horse');
  assert.equal(login.userId, userId);
  assert.deepEqual(login.wallets, []);
  await rejectsWith(auth.logIn('alice', 'wrong'), 'CREDENTIALS_INVALID');
  await rejectsWith(auth.logIn('nobody', 'correct horse'), 'CREDENTIALS_INVALID');
});

test('SIWE needs a fresh login token, used once', async () => {
  const { auth, wallet, login, message, advance } = await setup();
  const sign = async (loginToken: string) => {
    const msg = message(auth.createNonce());
    return auth.signIn(loginToken, msg, await wallet.signMessage({ message: msg }), 'eoa');
  };
  await rejectsWith(sign('made-up'), 'TOKEN_INVALID');
  const token = await login();
  await sign(token);
  await rejectsWith(sign(token), 'TOKEN_INVALID');
  const stale = await login();
  advance(5 * 60_000);
  await rejectsWith(sign(stale), 'TOKEN_EXPIRED');
});

test('a user can link several wallets; a wallet belongs to one user', async () => {
  const { auth, wallet, login, message, signIn } = await setup();
  await signIn();
  const second = privateKeyToAccount(generatePrivateKey());
  const msg2 = message(auth.createNonce(), { address: second.address });
  await auth.signIn(await login(), msg2, await second.signMessage({ message: msg2 }), 'eoa');
  await signIn(); // a known wallet signs in again without duplicating
  assert.deepEqual((await auth.logIn('alice', 'correct horse')).wallets, [
    wallet.address.toLowerCase(),
    second.address.toLowerCase(),
  ]);

  await auth.signUp('bob', 'bob password');
  const bob = (await auth.logIn('bob', 'bob password')).loginToken;
  const msg = message(auth.createNonce());
  await rejectsWith(auth.signIn(bob, msg, await wallet.signMessage({ message: msg }), 'eoa'), 'WALLET_TAKEN');
});

test('wrong passwords lock the username after the configured limit, then it unlocks', async () => {
  let now = 0;
  const auth = new Auth({ domain: DOMAIN, chainIds: [1], client, now: () => now, maxFailedLogins: 2, lockoutMs: 60_000 });
  await auth.signUp('carol', 'carol password');
  await rejectsWith(auth.logIn('carol', 'nope'), 'CREDENTIALS_INVALID');
  await rejectsWith(auth.logIn('carol', 'nope'), 'ACCOUNT_LOCKED');
  await rejectsWith(auth.logIn('carol', 'carol password'), 'ACCOUNT_LOCKED'); // even the right one
  now += 60_000;
  await auth.logIn('carol', 'carol password');
  // A success resets the count.
  await rejectsWith(auth.logIn('carol', 'nope'), 'CREDENTIALS_INVALID');
  await auth.logIn('carol', 'carol password');
  await rejectsWith(auth.logIn('carol', 'nope'), 'CREDENTIALS_INVALID');
});

test('default limit is 3 wrong passwords', async () => {
  const { auth } = await setup();
  await rejectsWith(auth.logIn('alice', 'x'), 'CREDENTIALS_INVALID');
  await rejectsWith(auth.logIn('alice', 'x'), 'CREDENTIALS_INVALID');
  await rejectsWith(auth.logIn('alice', 'x'), 'ACCOUNT_LOCKED');
});
