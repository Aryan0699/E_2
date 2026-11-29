import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  checkDailyTransactionsAcrossWallets,
  checkMonthlyTransactionsAcrossWallets,
  evaluateBatchLimits,
  type AcrossWalletLimits,
  type PolicyRequest,
  type UserConfigurables,
} from '../../../src/policy/index.js';
import { dummyTransactionHistory } from './transaction-history.fixture.js';

const NOW = 1_800_000_000_000_000_000n;
const DAY = 86_400_000_000_000n;
const request: PolicyRequest = {
  requestId: 'multi-wallet-prompt', userId: 'alice', walletAddress: '0x1111111111111111111111111111111111111111',
  tasks: [2n, 1n].map((amount, index) => ({
    taskId: `task-${index}`, kind: 'native_transfer', chainId: 1,
    account: { type: 'eoa', address: '0x1111111111111111111111111111111111111111' },
    recipient: '0x2222222222222222222222222222222222222222',
    asset: { kind: 'native' }, amount: amount.toString(),
  })),
};
const walletPolicy: UserConfigurables = {
  version: '1', supportedOperations: ['native_transfer'], allowedChains: [1],
  maximumTransactionAmounts: [], maximumPromptAmounts: [], maximumGasCosts: [],
  dailySpendingLimits: [], monthlySpendingLimits: [],
  autopay: { enabled: false, maximumTransactionAmount: '0' },
};
const limits: AcrossWalletLimits = {
  version: '1',
  dailyTransLimitAcrossWallets: [{ chainId: 1, asset: 'native', amount: '11' }],
  monthlyTransLimitAcrossWallets: [{ chainId: 1, asset: 'native', amount: '20' }],
};

test('daily total includes all of this user’s wallets and the full prompt once', (t) => {
  const db = dummyTransactionHistory();
  t.after(() => db.close());
  db.insert({ id: 'first', userId: 'alice', walletAddress: '0x1111111111111111111111111111111111111111', chainId: 1, asset: 'native', amount: '4', timestampNs: NOW - 1n });
  db.insert({ id: 'second', userId: 'alice', walletAddress: '0x2222222222222222222222222222222222222222', chainId: 1, asset: 'native', amount: '5', timestampNs: NOW - DAY });
  db.insert({ id: 'other-user', userId: 'bob', walletAddress: '0x3333333333333333333333333333333333333333', chainId: 1, asset: 'native', amount: '100', timestampNs: NOW });
  db.insert({ id: 'old', userId: 'alice', walletAddress: '0x2222222222222222222222222222222222222222', chainId: 1, asset: 'native', amount: '100', timestampNs: NOW - DAY - 1n });
  db.insert({ id: 'other-chain', userId: 'alice', walletAddress: '0x2222222222222222222222222222222222222222', chainId: 2, asset: 'native', amount: '100', timestampNs: NOW });

  const result = evaluateBatchLimits(request, walletPolicy, db.history, NOW, limits);
  assert.equal(result.success, false);
  assert.equal(result.policyId, 24);
  assert.match(result.reason, /DAILY_ACROSS_WALLETS_LIMIT_EXCEEDED/);
  assert.deepEqual(checkDailyTransactionsAcrossWallets(request, {
    ...limits, dailyTransLimitAcrossWallets: [{ chainId: 1, asset: 'native', amount: '12' }],
  }, db.history, NOW), { success: true, reason: 'success', policyId: null });
});

test('monthly total uses a rolling 30-day window and its own policy ID', (t) => {
  const db = dummyTransactionHistory();
  t.after(() => db.close());
  db.insert({ id: '0x1111111111111111111111111111111111111111', userId: 'alice', walletAddress: '0x1111111111111111111111111111111111111111', chainId: 1, asset: 'native', amount: '7', timestampNs: NOW - 29n * DAY });
  db.insert({ id: '0x2222222222222222222222222222222222222222', userId: 'alice', walletAddress: '0x2222222222222222222222222222222222222222', chainId: 1, asset: 'native', amount: '6', timestampNs: NOW - 30n * DAY });
  db.insert({ id: 'outside', userId: 'alice', walletAddress: '0x2222222222222222222222222222222222222222', chainId: 1, asset: 'native', amount: '100', timestampNs: NOW - 30n * DAY - 1n });
  const monthly = { ...limits, dailyTransLimitAcrossWallets: [], monthlyTransLimitAcrossWallets: [{ chainId: 1, asset: 'native' as const, amount: '15' }] };
  assert.equal(checkMonthlyTransactionsAcrossWallets(request, monthly, db.history, NOW).policyId, 25);
  assert.deepEqual(checkMonthlyTransactionsAcrossWallets(request, {
    ...monthly, monthlyTransLimitAcrossWallets: [{ chainId: 1, asset: 'native', amount: '16' }],
  }, db.history, NOW), { success: true, reason: 'success', policyId: null });
});

test('configured across-wallet limits fail closed without history', () => {
  assert.equal(checkDailyTransactionsAcrossWallets(request, limits).policyId, 24);
  assert.equal(checkMonthlyTransactionsAcrossWallets(request, limits).policyId, 25);
  assert.deepEqual(evaluateBatchLimits(request, walletPolicy, undefined, NOW, {
    ...limits, dailyTransLimitAcrossWallets: [], monthlyTransLimitAcrossWallets: [],
  }), { success: true, reason: 'success', policyId: null });
  assert.deepEqual(checkDailyTransactionsAcrossWallets(request, {
    ...limits, dailyTransLimitAcrossWallets: [{ chainId: 2, asset: 'native', amount: '1' }],
  }), { success: true, reason: 'success', policyId: null });
});
