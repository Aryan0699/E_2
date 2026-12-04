import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';

import { Auth, AuthError, InMemorySessionStore, InMemoryUserStore } from '../../../src/auth.js';

const ALICE_ACCOUNT = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
const OTHER_ACCOUNT = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');

function setupAuth() {
  const users = new InMemoryUserStore();
  const sessions = new InMemorySessionStore();
  const auth = new Auth({
    domain: 'localhost:5173',
    chainIds: [11155111],
    client: {} as PublicClient,
    users,
    sessions,
  });
  return { auth, users, sessions };
}

async function buildSiwe(auth: Auth, account: ReturnType<typeof privateKeyToAccount>) {
  const nonce = auth.createNonce();
  const message = createSiweMessage({
    domain: 'localhost:5173',
    address: account.address,
    uri: 'http://localhost:5173',
    version: '1',
    chainId: 11155111,
    nonce,
    statement: 'Reset password for your wallet assistant account.',
  });
  const signature = await account.signMessage({ message });
  return { message, signature };
}

test('resetPasswordWithSiwe updates password, clears lockout, and revokes existing sessions', async () => {
  const { auth, users } = setupAuth();
  const { userId } = await auth.signUp('alice', 'old-password-123');
  users.linkWallet(userId, ALICE_ACCOUNT.address.toLowerCase() as `0x${string}`);

  // Create an active session before reset.
  const login = await auth.logIn('alice', 'old-password-123');
  const sessionToken = auth.resumeSession(login.loginToken, ALICE_ACCOUNT.address.toLowerCase() as `0x${string}`, 11155111);
  assert.equal(auth.authenticate(sessionToken, ['user']).userId, userId);

  // Trigger lockout with wrong passwords.
  for (let i = 0; i < 3; i++) {
    await assert.rejects(() => auth.logIn('alice', 'wrong-password'));
  }
  await assert.rejects(
    () => auth.logIn('alice', 'old-password-123'),
    (err: unknown) => err instanceof AuthError && err.code === 'ACCOUNT_LOCKED',
  );

  // Reset password using linked wallet SIWE signature.
  const { message, signature } = await buildSiwe(auth, ALICE_ACCOUNT);
  const reset = await auth.resetPasswordWithSiwe('alice', 'new-password-456', message, signature);
  assert.equal(reset.userId, userId);
  assert.equal(reset.revokedSessionIds.length, 1);

  // Old session is revoked.
  assert.throws(
    () => auth.authenticate(sessionToken, ['user']),
    (err: unknown) => err instanceof AuthError && err.code === 'TOKEN_INVALID',
  );

  // Old password no longer works; new password works immediately (lockout cleared).
  await assert.rejects(
    () => auth.logIn('alice', 'old-password-123'),
    (err: unknown) => err instanceof AuthError && err.code === 'CREDENTIALS_INVALID',
  );
  const nextLogin = await auth.logIn('alice', 'new-password-456');
  assert.equal(nextLogin.userId, userId);
});

test('resetPasswordWithSiwe rejects an unlinked wallet or unknown user', async () => {
  const { auth, users } = setupAuth();
  const { userId } = await auth.signUp('alice', 'old-password-123');
  users.linkWallet(userId, ALICE_ACCOUNT.address.toLowerCase() as `0x${string}`);

  const unlinked = await buildSiwe(auth, OTHER_ACCOUNT);
  await assert.rejects(
    () => auth.resetPasswordWithSiwe('alice', 'new-password-456', unlinked.message, unlinked.signature),
    (err: unknown) => err instanceof AuthError && err.code === 'WALLET_NOT_LINKED',
  );

  const missingUser = await buildSiwe(auth, ALICE_ACCOUNT);
  await assert.rejects(
    () => auth.resetPasswordWithSiwe('nobody', 'new-password-456', missingUser.message, missingUser.signature),
    (err: unknown) => err instanceof AuthError && err.code === 'WALLET_NOT_LINKED',
  );
});
