import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import express from 'express';

import { AuthError, type Auth, type Session } from '../../../src/auth.js';
import { closeDatabase, initDatabase, queryOne } from '../../../src/db/index.js';
import { errorHandler } from '../../../src/http/middleware/error-handler.js';
import { requestId } from '../../../src/http/middleware/request-id.js';
import { policyRoutes } from '../../../src/http/routes/policy.routes.js';
import { createPolicyService } from '../../../src/http/services/policy.service.js';
import { createLogger } from '../../../src/logger/logger.js';
import { createPolicyEngineAdapter } from '../../../src/orchestrator/adapters/policy-engine.adapter.js';
import { acrossWalletPolicyStore } from '../../../src/repositories/across-wallet-policy.repository.js';
import { userPolicyStore } from '../../../src/repositories/user-policy.repository.js';
import { ExecutionIntentSchema } from '../../../src/simulator/index.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';

const FIRST_WALLET = '0x1111111111111111111111111111111111111111';
const SECOND_WALLET = '0x3333333333333333333333333333333333333333';
const session = (userId: string, walletId = FIRST_WALLET): Session => ({
  authSessionId: `session-${userId}`, userId,
  address: walletId as `0x${string}`,
  accountType: 'eoa', chainId: 31337, actor: 'user', expiresAt: Date.now() + 60_000,
});
const auth = {
  requirePolicyUnlock() {},
  async unlockPolicy() { return Date.now() + 300_000; },
  authenticate(token: string) {
    if (token === 'alice-wallet2') return session('alice', SECOND_WALLET);
    if (token === 'carol-wallet2') return session('carol', SECOND_WALLET);
    if (token === 'erin-wallet2') return session('erin', SECOND_WALLET);
    if (token !== 'alice' && token !== 'bob' && token !== 'carol' && token !== 'dave' && token !== 'erin') throw new AuthError('TOKEN_INVALID');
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
  app.use('/policy', policyRoutes({ auth, policy: createPolicyService(userPolicyStore, acrossWalletPolicyStore) }));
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
  assert.equal((await fetch(`${base}/across-wallets`)).status, 401);
});

test('user-wide limits are shared by this user’s wallets and isolated from another user', async () => {
  assert.deepEqual(await (await fetch(`${base}/across-wallets`, { headers: headers('alice') })).json(), { limits: null });
  const saved = await fetch(`${base}/across-wallets`, {
    method: 'PUT', headers: headers('alice'),
    body: JSON.stringify({ dailyTransLimitAcrossWallets: [{ chainId: 31337, asset: 'native', amount: '20' }] }),
  });
  assert.equal(saved.status, 200);
  const expected = { version: '1', dailyTransLimitAcrossWallets: [{ chainId: 31337, asset: 'native', amount: '20' }], monthlyTransLimitAcrossWallets: [] };
  assert.deepEqual(await saved.json(), { success: true, limits: expected });
  assert.deepEqual(await (await fetch(`${base}/across-wallets`, { headers: headers('alice-wallet2') })).json(), { limits: expected });
  assert.deepEqual(await (await fetch(`${base}/across-wallets`, { headers: headers('bob') })).json(), { limits: null });
  const updated = await fetch(`${base}/across-wallets`, {
    method: 'PUT', headers: headers('alice-wallet2'),
    body: JSON.stringify({ monthlyTransLimitAcrossWallets: [{ chainId: 31337, asset: 'native', amount: '100' }] }),
  });
  assert.equal(updated.status, 200);
  assert.deepEqual(await (await fetch(`${base}/across-wallets`, { headers: headers('alice') })).json(), {
    limits: { ...expected, monthlyTransLimitAcrossWallets: [{ chainId: 31337, asset: 'native', amount: '100' }] },
  });
  const globalRow = queryOne<{ wallet_address: string }>(
    'SELECT wallet_address FROM user_policy_configs WHERE user_id = ? AND wallet_address = ?', ['alice', '*'],
  );
  assert.deepEqual(globalRow, { wallet_address: '*' });
  assert.equal(queryOne<{ total: number }>(
    "SELECT count(*) AS total FROM sqlite_master WHERE type = 'table' AND name = 'user_across_wallet_limits'",
  )?.total, 0);
});

test('an invalid user-wide update returns a reason and leaves saved limits intact', async () => {
  const before = await (await fetch(`${base}/across-wallets`, { headers: headers('alice') })).json();
  const failed = await fetch(`${base}/across-wallets`, {
    method: 'PUT', headers: headers('alice'),
    body: JSON.stringify({ dailyTransLimitAcrossWallets: [
      { chainId: 31337, asset: 'native', amount: '10' },
      { chainId: 31337, asset: 'native', amount: '20' },
    ] }),
  });
  assert.equal(failed.status, 422);
  assert.equal((await failed.json() as { success: boolean; policyId: number }).policyId, 0);
  assert.deepEqual(await (await fetch(`${base}/across-wallets`, { headers: headers('alice') })).json(), before);
});

test('partial across-wallet updates cannot put monthly below daily', async () => {
  const before = await (await fetch(`${base}/across-wallets`, { headers: headers('alice') })).json();
  for (const update of [
    { monthlyTransLimitAcrossWallets: [{ chainId: 31337, asset: 'native', amount: '19' }] },
    { dailyTransLimitAcrossWallets: [{ chainId: 31337, asset: 'native', amount: '101' }] },
  ]) {
    const response = await fetch(`${base}/across-wallets`, {
      method: 'PUT', headers: headers('alice-wallet2'), body: JSON.stringify(update),
    });
    assert.equal(response.status, 422);
    assert.deepEqual(await response.json(), {
      success: false,
      reason: 'MONTHLY_ACROSS_WALLETS_LIMIT_BELOW_DAILY_LIMIT: The monthly across-wallet limit for 31337:native is less than the daily across-wallet limit.',
      policyId: 27,
    });
    assert.deepEqual(await (await fetch(`${base}/across-wallets`, { headers: headers('alice') })).json(), before);
  }
});

test('first PUT accepts one optional permission and later accepts the full policy', async () => {
  assert.deepEqual(await (await get('alice')).json(), { policy: null });
  const initial = await put('alice', { allowedChains: [31337] });
  assert.equal(initial.status, 200);
  assert.deepEqual(await (await get('alice')).json(), { policy: {
    version: '1', supportedOperations: [], allowedChains: [31337], maximumTransactionAmounts: [],
    maximumPromptAmounts: [], maximumGasCosts: [], dailySpendingLimits: [], monthlySpendingLimits: [],
  } });

  const saved = await put('alice', fullPolicy);
  assert.equal(saved.status, 200);
  assert.equal((await saved.json() as { success: boolean }).success, true);
  assert.deepEqual(await (await get('alice')).json(), { policy: { version: '1', ...fullPolicy } });
  assert.deepEqual(await (await get('bob')).json(), { policy: null });
});

test('first save of allowed operations fills other fields without restricting them', async () => {
  assert.deepEqual(await (await get('carol')).json(), { policy: null });
  const response = await put('carol', { supportedOperations: ['native_transfer'] });
  assert.equal(response.status, 200);
  assert.deepEqual(await (await get('carol')).json(), { policy: {
    version: '1', supportedOperations: ['native_transfer'], allowedChains: [],
    maximumTransactionAmounts: [], maximumPromptAmounts: [], maximumGasCosts: [],
    dailySpendingLimits: [], monthlySpendingLimits: [],
  } });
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

test('partial wallet updates cannot put monthly below daily', async () => {
  for (const update of [
    { monthlySpendingLimits: [{ chainId: 31337, asset: 'native', amount: '9' }] },
    { dailySpendingLimits: [{ chainId: 31337, asset: 'native', amount: '21' }] },
  ]) {
    const response = await put('alice', update);
    assert.equal(response.status, 422);
    assert.deepEqual(await response.json(), {
      success: false,
      reason: 'MONTHLY_LIMIT_BELOW_DAILY_LIMIT: The monthly limit for 31337:native is less than the daily limit.',
      policyId: 26,
    });
    assert.deepEqual(await (await get('alice')).json(), { policy: { version: '1', ...fullPolicy } });
  }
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

test('the adapter reads saved permissions and allows users without a policy', async () => {
  const engine = createPolicyEngineAdapter({
    getUserPolicy: userPolicyStore.get,
    getAcrossWalletLimits: acrossWalletPolicyStore.get,
    phoneBook: { version: '1', blocked: [] },
    history: { sumSince: () => 0n, sumAcrossWalletsSince: () => 0n },
  });
  const intent = (walletAddress = FIRST_WALLET) => ExecutionIntentSchema.parse({
    version: '1', requestId: 'policy-http-test', chainId: 31337,
    account: { type: 'eoa', address: walletAddress },
    steps: [{ kind: 'native_transfer', to: '0x2222222222222222222222222222222222222222', value: '9', data: '0x' }],
  });
  const context = (userId: string, walletId = FIRST_WALLET) => ({ userId, walletId, sessionId: 's', source: 'USER' });
  assert.deepEqual(await engine.evaluatePreBatch!(intent(), context('alice')), { allowed: true });
  assert.deepEqual(await engine.evaluatePreBatch!(intent(SECOND_WALLET), context('alice', SECOND_WALLET)), { allowed: true });
  assert.deepEqual(await engine.evaluatePreBatch!(intent('0x4444444444444444444444444444444444444444'), context('alice', '0x4444444444444444444444444444444444444444')), { allowed: true });
  assert.deepEqual(await engine.evaluatePreBatch!(intent(), context('bob')), { allowed: true });
  assert.deepEqual(await engine.evaluatePreSimulation({ stepIndex: 1, resolvedIntent: intent() }, context('bob')), { allowed: true });
  const blockedWithoutPolicy = createPolicyEngineAdapter({
    getUserPolicy: userPolicyStore.get,
    getAcrossWalletLimits: acrossWalletPolicyStore.get,
    getPhoneBook: () => ({ version: '1', blocked: [{ address: '0x2222222222222222222222222222222222222222', reason: 'blocked' }] }),
  });
  const blocked = await blockedWithoutPolicy.evaluatePreSimulation({ stepIndex: 1, resolvedIntent: intent() }, context('bob'));
  assert.equal(blocked.allowed, false);
  if (!blocked.allowed) assert.equal(blocked.reasonCode, 'recipient_blocked');
  assert.equal((await put('alice', {
    maximumTransactionAmounts: [{ chainId: 31337, asset: 'native', amount: '8' }],
    maximumPromptAmounts: [{ chainId: 31337, asset: 'native', amount: '8' }],
  })).status, 200);
  const denied = await engine.evaluatePreBatch!(intent(), context('alice'));
  assert.equal(denied.allowed, false);
  if (!denied.allowed) assert.equal(denied.policyId, 1);
  const sameIntent = intent();
  assert.equal((await engine.evaluatePreBatch!(sameIntent, context('alice'))).allowed, false);
  assert.equal((await engine.evaluatePreBatch!(intent(SECOND_WALLET), context('alice', SECOND_WALLET))).allowed, true);

  const globalDeny = createPolicyEngineAdapter({
    getUserPolicy: userPolicyStore.get,
    getAcrossWalletLimits: acrossWalletPolicyStore.get,
    phoneBook: { version: '1', blocked: [] },
    history: { sumSince: () => 0n, sumAcrossWalletsSince: () => 20n },
  });
  const acrossDecision = await globalDeny.evaluatePreBatch!(intent(SECOND_WALLET), context('alice', SECOND_WALLET));
  assert.equal(acrossDecision.allowed, false);
  if (!acrossDecision.allowed) assert.equal(acrossDecision.policyId, 24);
});

test('a single limit can be saved, validated against a later limit, and cleared', async () => {
  assert.deepEqual(await (await get('bob')).json(), { policy: null });
  const prompt = [{ chainId: 31337, asset: 'native', amount: '10000000000000000' }];
  assert.equal((await put('bob', { maximumPromptAmounts: prompt })).status, 200);
  assert.deepEqual((await (await get('bob')).json() as { policy: { maximumPromptAmounts: unknown } }).policy.maximumPromptAmounts, prompt);
  const invalid = await put('bob', { dailySpendingLimits: [{ chainId: 31337, asset: 'native', amount: '1' }] });
  assert.equal(invalid.status, 422);
  assert.equal((await invalid.json() as { policyId: number }).policyId, 16);
  assert.deepEqual((await (await get('bob')).json() as { policy: { dailySpendingLimits: unknown } }).policy.dailySpendingLimits, []);
  assert.equal((await put('bob', { maximumPromptAmounts: [] })).status, 200);
  assert.deepEqual((await (await get('bob')).json() as { policy: { maximumPromptAmounts: unknown } }).policy.maximumPromptAmounts, []);
});

test('custom chain names and IDs are stored together and invalid metadata is rejected', async () => {
  const saved = await put('bob', {
    allowedChains: [1, 31337], customChains: [{ name: 'Local chain', chainId: 31337 }],
  });
  assert.equal(saved.status, 200);
  const expected = (await (await get('bob')).json() as { policy: { allowedChains: number[]; customChains: unknown } }).policy;
  assert.deepEqual(expected.allowedChains, [1, 31337]);
  assert.deepEqual(expected.customChains, [{ name: 'Local chain', chainId: 31337 }]);

  const invalid = await put('bob', { customChains: [{ name: 'Wrong ID', chainId: 42161 }] });
  assert.equal(invalid.status, 422);
  assert.equal((await invalid.json() as { policyId: number }).policyId, 19);
  assert.deepEqual((await (await get('bob')).json() as { policy: { customChains: unknown } }).policy.customChains, expected.customChains);

  assert.equal((await put('bob', { allowedChains: [1] })).status, 200);
  assert.deepEqual((await (await get('bob')).json() as { policy: { customChains: unknown } }).policy.customChains, []);
});

test('monthly across-wallet cap checks every wallet and rejects changes from either PUT route', async () => {
  const limit = (amount: string) => [{ chainId: 31337, asset: 'native', amount }];
  assert.equal((await put('carol', {
    maximumTransactionAmounts: limit('8'), maximumPromptAmounts: limit('10'),
    dailySpendingLimits: limit('12'),
  })).status, 200);
  assert.equal((await put('carol-wallet2', { dailySpendingLimits: limit('15') })).status, 200);

  const tooLow = await fetch(`${base}/across-wallets`, {
    method: 'PUT', headers: headers('carol'), body: JSON.stringify({ monthlyTransLimitAcrossWallets: limit('14') }),
  });
  assert.equal(tooLow.status, 422);
  const rejection = await tooLow.json() as { policyId: number; reason: string };
  assert.equal(rejection.policyId, 30);
  assert.match(rejection.reason, new RegExp(SECOND_WALLET));
  assert.deepEqual(await (await fetch(`${base}/across-wallets`, { headers: headers('carol') })).json(), { limits: null });

  assert.equal((await fetch(`${base}/across-wallets`, {
    method: 'PUT', headers: headers('carol'), body: JSON.stringify({ monthlyTransLimitAcrossWallets: limit('15') }),
  })).status, 200);
  const walletBefore = await (await get('carol')).json();
  const walletRejected = await put('carol', { dailySpendingLimits: limit('16') });
  assert.equal(walletRejected.status, 422);
  assert.equal((await walletRejected.json() as { policyId: number }).policyId, 30);
  assert.deepEqual(await (await get('carol')).json(), walletBefore);
});

test('monthly wallet cap rejects a higher prompt or transaction cap on first save', async () => {
  const limit = (amount: string) => [{ chainId: 31337, asset: 'native', amount }];
  const prompt = await put('dave', { maximumPromptAmounts: limit('10'), monthlySpendingLimits: limit('9') });
  assert.equal(prompt.status, 422);
  assert.equal((await prompt.json() as { policyId: number }).policyId, 28);
  assert.deepEqual(await (await get('dave')).json(), { policy: null });

  const transaction = await put('dave', { maximumTransactionAmounts: limit('10'), monthlySpendingLimits: limit('9') });
  assert.equal(transaction.status, 422);
  assert.equal((await transaction.json() as { policyId: number }).policyId, 29);
  assert.deepEqual(await (await get('dave')).json(), { policy: null });
  assert.equal((await put('dave', {
    maximumTransactionAmounts: limit('10'), maximumPromptAmounts: limit('10'), monthlySpendingLimits: limit('10'),
  })).status, 200);
});


test('cross-wallet caps reject conflicts from both PUT routes and keep saved rows', async () => {
  const limits = (amount: string) => [{ chainId: 31337, asset: 'native', amount }];
  const putAcross = (body: unknown) => fetch(`${base}/across-wallets`, {
    method: 'PUT', headers: headers('erin'), body: JSON.stringify(body),
  });
  assert.equal((await put('erin', { dailySpendingLimits: limits('10'), monthlySpendingLimits: limits('20') })).status, 200);
  assert.equal((await put('erin-wallet2', { dailySpendingLimits: limits('12'), monthlySpendingLimits: limits('25') })).status, 200);
  const dailyConflict = await putAcross({ dailyTransLimitAcrossWallets: limits('9') });
  assert.equal(dailyConflict.status, 422);
  assert.equal((await dailyConflict.json() as { policyId: number }).policyId, 33);
  assert.deepEqual(await (await fetch(`${base}/across-wallets`, { headers: headers('erin') })).json(), { limits: null });

  assert.equal((await putAcross({ dailyTransLimitAcrossWallets: limits('12'), monthlyTransLimitAcrossWallets: limits('25') })).status, 200);
  const beforeWallet = await (await get('erin')).json();
  const walletDailyConflict = await put('erin', { dailySpendingLimits: limits('13') });
  assert.equal(walletDailyConflict.status, 422);
  assert.equal((await walletDailyConflict.json() as { policyId: number }).policyId, 33);
  assert.deepEqual(await (await get('erin')).json(), beforeWallet);

  const walletMonthlyConflict = await put('erin', { monthlySpendingLimits: limits('26') });
  assert.equal(walletMonthlyConflict.status, 422);
  assert.equal((await walletMonthlyConflict.json() as { policyId: number }).policyId, 36);
  assert.deepEqual(await (await get('erin')).json(), beforeWallet);

  const beforeAcross = await (await fetch(`${base}/across-wallets`, { headers: headers('erin') })).json();
  const acrossMonthlyConflict = await putAcross({ monthlyTransLimitAcrossWallets: limits('24') });
  assert.equal(acrossMonthlyConflict.status, 422);
  assert.equal((await acrossMonthlyConflict.json() as { policyId: number }).policyId, 36);
  assert.deepEqual(await (await fetch(`${base}/across-wallets`, { headers: headers('erin') })).json(), beforeAcross);
});
