import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PublicClient } from 'viem';

import { Auth, AuthError, InMemorySessionStore, InMemoryUserStore } from '../../../src/auth.js';

const ALICE_WALLET = '0x1111111111111111111111111111111111111111' as const;
const OTHER_WALLET = '0x2222222222222222222222222222222222222222' as const;

function setupAuth() {
  const users = new InMemoryUserStore();
  const sessions = new InMemorySessionStore();
  const auth = new Auth({
    domain: 'localhost:5173',
    chainIds: [11155111, 31337],
    client: {} as PublicClient,
    users,
    sessions,
  });
  return { auth, users };
}

test('resumeSession issues a session for an already-linked wallet without SIWE and consumes loginToken', async () => {
  const { auth, users } = setupAuth();
  const { userId } = await auth.signUp('alice', 'pw-12345678');
  assert.equal(users.linkWallet(userId, ALICE_WALLET), true);

  const login = await auth.logIn('alice', 'pw-12345678');
  assert.deepEqual(login.wallets, [ALICE_WALLET]);

  const token = auth.resumeSession(login.loginToken, ALICE_WALLET, 11155111);
  const session = auth.authenticate(token, ['user']);
  assert.equal(session.userId, userId);
  assert.equal(session.address, ALICE_WALLET);
  assert.equal(session.chainId, 11155111);

  assert.throws(
    () => auth.resumeSession(login.loginToken, ALICE_WALLET, 11155111),
    (err: unknown) => err instanceof AuthError && err.code === 'TOKEN_INVALID',
  );
});

test('resumeSession rejects an unlinked wallet or unsupported chain', async () => {
  const { auth, users } = setupAuth();
  const { userId } = await auth.signUp('alice', 'pw-12345678');
  users.linkWallet(userId, ALICE_WALLET);

  const login1 = await auth.logIn('alice', 'pw-12345678');
  assert.throws(
    () => auth.resumeSession(login1.loginToken, OTHER_WALLET, 11155111),
    (err: unknown) => err instanceof AuthError && err.code === 'WALLET_NOT_LINKED',
  );

  const login2 = await auth.logIn('alice', 'pw-12345678');
  assert.throws(
    () => auth.resumeSession(login2.loginToken, ALICE_WALLET, 1),
    (err: unknown) => err instanceof AuthError && err.code === 'CHAIN_NOT_ALLOWED',
  );
});
