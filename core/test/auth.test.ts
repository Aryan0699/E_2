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

function setup() {
  let now = Date.parse('2026-11-15T10:00:00Z');
  const auth = new Auth({ domain: DOMAIN, chainIds: [1], client, now: () => now });
  const wallet = privateKeyToAccount(generatePrivateKey());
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
    return auth.signIn(msg, await wallet.signMessage({ message: msg }), 'eoa');
  };
  return { auth, wallet, message, signIn, advance: (ms: number) => (now += ms) };
}

async function rejectsWith(promise: Promise<unknown>, code: string) {
  await assert.rejects(promise, (e: { code?: string }) => e.code === code);
}

test('wallet sign-in yields a user session usable by the resolver', async () => {
  const { auth, wallet, signIn } = setup();
  const session = auth.authenticate(await signIn(), ['user']);
  assert.equal(session.address, wallet.address.toLowerCase());
  assert.equal(session.actor, 'user');
  assert.deepEqual(toResolutionContext(session, 'USER'), {
    userId: wallet.address.toLowerCase(),
    sessionId: session.sessionId,
    chainId: 1,
    source: 'USER',
    account: { type: 'eoa', address: wallet.address.toLowerCase() },
  });
});

test('a nonce works once', async () => {
  const { auth, wallet, message } = setup();
  const msg = message(auth.createNonce());
  const signature = await wallet.signMessage({ message: msg });
  await auth.signIn(msg, signature, 'eoa');
  await rejectsWith(auth.signIn(msg, signature, 'eoa'), 'NONCE_INVALID');
  await rejectsWith(auth.signIn(message('unknownnonce123'), signature, 'eoa'), 'NONCE_INVALID');
});

test('rejects wrong signer, domain and chain', async () => {
  const { auth, message, signIn } = setup();
  const other = privateKeyToAccount(generatePrivateKey());
  const msg = message(auth.createNonce());
  await rejectsWith(auth.signIn(msg, await other.signMessage({ message: msg }), 'eoa'), 'SIGNATURE_INVALID');
  await rejectsWith(signIn({ domain: 'evil.example.com' }), 'SIGNATURE_INVALID');
  await rejectsWith(signIn({ chainId: 137 }), 'CHAIN_NOT_ALLOWED');
});

test('agent token can prepare but not approve, and dies with the session', async () => {
  const { auth, signIn } = setup();
  const userToken = await signIn();
  const agentToken = auth.issueAgentToken(userToken);

  const agent = auth.authenticate(agentToken, ['user', 'agent']);
  assert.equal(agent.actor, 'agent');
  assert.throws(() => auth.authenticate(agentToken, ['user']), { code: 'ACTOR_NOT_ALLOWED' });
  assert.throws(() => auth.issueAgentToken(agentToken), { code: 'ACTOR_NOT_ALLOWED' });

  assert.throws(() => auth.revoke(agentToken), { code: 'ACTOR_NOT_ALLOWED' });
  assert.throws(() => auth.revoke(agent.sessionId), { code: 'TOKEN_INVALID' });
  auth.revoke(userToken);
  assert.throws(() => auth.authenticate(userToken, ['user']), { code: 'TOKEN_INVALID' });
  assert.throws(() => auth.authenticate(agentToken, ['agent']), { code: 'TOKEN_INVALID' });
});

test('withAuth runs the step only for allowed actors, with the verified session', async () => {
  const { auth, wallet, signIn } = setup();
  const userToken = await signIn();
  const agentToken = auth.issueAgentToken(userToken);
  const approve = auth.withAuth(['user'], (session, id: string) => `${session.address}:${id}`);

  assert.equal(approve(userToken, 'tx1'), `${wallet.address.toLowerCase()}:tx1`);
  assert.throws(() => approve(agentToken, 'tx1'), { code: 'ACTOR_NOT_ALLOWED' });
  assert.throws(() => approve('made-up', 'tx1'), { code: 'TOKEN_INVALID' });
});

test('tokens expire', async () => {
  const { auth, signIn, advance } = setup();
  const userToken = await signIn();
  const agentToken = auth.issueAgentToken(userToken);
  advance(10 * 60_000);
  assert.throws(() => auth.authenticate(agentToken, ['agent']), { code: 'TOKEN_EXPIRED' });
  auth.authenticate(userToken, ['user']);
  advance(5 * 60_000);
  assert.throws(() => auth.authenticate(userToken, ['user']), { code: 'TOKEN_EXPIRED' });
  assert.throws(() => auth.authenticate('made-up', ['user']), { code: 'TOKEN_INVALID' });
});
