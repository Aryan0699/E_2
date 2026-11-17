import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import express from 'express';

import { AuthError, type Auth, type Session } from '../../../src/auth.js';
import { closeDatabase, initDatabase } from '../../../src/db/index.js';
import { errorHandler } from '../../../src/http/middleware/error-handler.js';
import { requestId } from '../../../src/http/middleware/request-id.js';
import { policyRoutes } from '../../../src/http/routes/policy.routes.js';
import { createPolicyService } from '../../../src/http/services/policy.service.js';
import { createLogger } from '../../../src/logger/logger.js';
import { createPolicyEngineAdapter } from '../../../src/orchestrator/adapters/policy-engine.adapter.js';
import { userPolicyStore } from '../../../src/repositories/user-policy.repository.js';
import { ExecutionIntentSchema } from '../../../src/simulator/index.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';

const FIRST_WALLET = '0x1111111111111111111111111111111111111111';
const SECOND_WALLET = '0x3333333333333333333333333333333333333333';
const session = (userId: string, walletId = FIRST_WALLET): Session => ({
  sessionId: `session-${userId}`, userId,
  address: walletId as `0x${string}`,
  accountType: 'eoa', chainId: 31337, actor: 'user', expiresAt: Date.now() + 60_000,
});
const auth = {
  authenticate(token: string) {
    if (token === 'alice-wallet2') return session('alice', SECOND_WALLET);
    if (token !== 'alice' && token !== 'bob') throw new AuthError('TOKEN_INVALID');
    return session(token);
  },
} as unknown as Auth;

const fullPolicy = {
  supportedOperations: ['native_transfer'], allowedChains: [31337],
  maximumTransactionAmounts: [{ chainId: 31337, asset: 'native', amount: '10' }],
  maximumPromptAmounts: [{ chainId: 31337, asset: 'native', amount: '10' }],
  maximumGasCosts: [{ chainId: 31337, amount: '100000' }],
  dailySpendingLimits: [{ chainId: 31337, asset: 'native', amount: '10' }],
  monthlySpendingLimits: [{ chainId: 31337, asset: 'native', amount: '20' }],
};

let directory: string;
let server: Server;
let base: string;
before(async () => {
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'policy-http-')));
  const config = testConfig({ APP_DB_PATH: path.join(directory, 'app.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
  const app = express();
  app.use(requestId());
  app.use(express.json({ limit: '32kb' }));
  app.use('/policy', policyRoutes({ auth, policy: createPolicyService(userPolicyStore) }));
  app.use(errorHandler(createLogger({ level: 'fatal', pretty: false, fd: 2 })));
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/policy`;
});
after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  closeDatabase();
  fs.rmSync(directory, { recursive: true, force: true });
});

const headers = (user: string) => ({ Authorization: `Bearer ${user}`, 'Content-Type': 'application/json' });
const put = (user: string, body: unknown) => fetch(base, { method: 'PUT', headers: headers(user), body: JSON.stringify(body) });
const get = (user: string) => fetch(base, { headers: headers(user) });

test('policy routes require a user session', async () => {
  assert.equal((await fetch(base)).status, 401);
  assert.equal((await fetch(base, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
});

test('first PUT requires a complete policy and saves it only after validation', async () => {
  assert.deepEqual(await (await get('alice')).json(), { policy: null });
  const incomplete = await put('alice', { allowedChains: [31337] });
  assert.equal(incomplete.status, 422);
  assert.equal((await incomplete.json() as { success: boolean }).success, false);
  assert.deepEqual(await (await get('alice')).json(), { policy: null });

  const saved = await put('alice', fullPolicy);
  assert.equal(saved.status, 200);
  assert.equal((await saved.json() as { success: boolean }).success, true);
  assert.deepEqual(await (await get('alice')).json(), { policy: { version: '1', ...fullPolicy } });
  assert.deepEqual(await (await get('bob')).json(), { policy: null });
});

test('one user has separate policies for two authenticated wallets', async () => {
  assert.deepEqual(await (await get('alice-wallet2')).json(), { policy: null });
  assert.equal((await put('alice-wallet2', { ...fullPolicy, maximumGasCosts: [{ chainId: 31337, amount: '50000' }] })).status, 200);
  assert.deepEqual(await (await get('alice-wallet2')).json(), {
    policy: { version: '1', ...fullPolicy, maximumGasCosts: [{ chainId: 31337, amount: '50000' }] },
  });
  assert.deepEqual(await (await get('alice')).json(), { policy: { version: '1', ...fullPolicy } });
  assert.deepEqual(await (await get('bob')).json(), { policy: null });
});

test('a violating partial PUT returns the policy ID and leaves the existing row unchanged', async () => {
  const failed = await put('alice', { maximumPromptAmounts: [{ chainId: 31337, asset: 'native', amount: '11' }] });
  assert.equal(failed.status, 422);
  assert.deepEqual(await failed.json(), {
    success: false,
    reason: 'PROMPT_LIMIT_EXCEEDS_DAILY_LIMIT: The per-prompt limit for 31337:native exceeds the daily limit.',
    policyId: 16,
  });
  assert.deepEqual(await (await get('alice')).json(), { policy: { version: '1', ...fullPolicy } });
});

test('the other cap relationships also reject updates without changing the stored policy', async () => {
  const transactionAbovePrompt = await put('alice', {
    maximumTransactionAmounts: [{ chainId: 31337, asset: 'native', amount: '11' }],
  });
  assert.equal(transactionAbovePrompt.status, 422);
  assert.equal((await transactionAbovePrompt.json() as { policyId: number }).policyId, 15);

  const transactionAboveDaily = await put('alice', {
    maximumPromptAmounts: [],
    maximumTransactionAmounts: [{ chainId: 31337, asset: 'native', amount: '11' }],
  });
  assert.equal(transactionAboveDaily.status, 422);
  assert.equal((await transactionAboveDaily.json() as { policyId: number }).policyId, 17);
  assert.deepEqual(await (await get('alice')).json(), { policy: { version: '1', ...fullPolicy } });
});

test('valid partial PUT changes only supplied fields; autopay cannot be enabled', async () => {
  const saved = await put('alice', { maximumGasCosts: [{ chainId: 31337, amount: '200000' }] });
  assert.equal(saved.status, 200);
  assert.deepEqual(await (await get('alice')).json(), {
    policy: { version: '1', ...fullPolicy, maximumGasCosts: [{ chainId: 31337, amount: '200000' }] },
  });
  assert.equal((await put('alice', { autopay: { enabled: true, maximumTransactionAmount: '1' } })).status, 400);
});

test('the adapter reads the saved user policy and denies users without one', async () => {
  const engine = createPolicyEngineAdapter({
    getUserPolicy: userPolicyStore.get,
    phoneBook: { version: '1', blocked: [] },
    history: { sumSince: () => 0n },
  });
  const intent = () => ExecutionIntentSchema.parse({
    version: '1', requestId: 'policy-http-test', chainId: 31337,
    account: { type: 'eoa', address: '0x1111111111111111111111111111111111111111' },
    steps: [{ kind: 'native_transfer', to: '0x2222222222222222222222222222222222222222', value: '9', data: '0x' }],
  });
  const context = (userId: string, walletId = FIRST_WALLET) => ({ userId, walletId, sessionId: 's', source: 'USER' });
  assert.deepEqual(await engine.evaluatePreBatch!(intent(), context('alice')), { allowed: true });
  assert.deepEqual(await engine.evaluatePreBatch!(intent(), context('alice', SECOND_WALLET)), { allowed: true });
  assert.deepEqual(await engine.evaluatePreBatch!(intent(), context('alice', '0x4444444444444444444444444444444444444444')), {
    allowed: false, reasonCode: 'policy_not_configured',
    message: 'Set up your policy before making a transaction.', policyId: 0,
  });
  assert.deepEqual(await engine.evaluatePreBatch!(intent(), context('bob')), {
    allowed: false, reasonCode: 'policy_not_configured',
    message: 'Set up your policy before making a transaction.', policyId: 0,
  });
  assert.equal((await put('alice', {
    maximumTransactionAmounts: [{ chainId: 31337, asset: 'native', amount: '8' }],
    maximumPromptAmounts: [{ chainId: 31337, asset: 'native', amount: '8' }],
  })).status, 200);
  const denied = await engine.evaluatePreBatch!(intent(), context('alice'));
  assert.equal(denied.allowed, false);
  if (!denied.allowed) assert.equal(denied.policyId, 1);
  const sameIntent = intent();
  assert.equal((await engine.evaluatePreBatch!(sameIntent, context('alice'))).allowed, false);
  assert.equal((await engine.evaluatePreBatch!(sameIntent, context('alice', SECOND_WALLET))).allowed, true);
});
