import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateBatchLimits, type PolicyRequest, type UserConfigurables } from '../../../src/policy/index.js';
import { dummyTransactionHistory } from './transaction-history.fixture.js';

const nowNs = 1_800_000_000_000_000_000n;
const dayNs = 86_400_000_000_000n;
const monthNs = 30n * dayNs;
const user: UserConfigurables = {
  version: '1', supportedOperations: ['native_transfer'], allowedChains: [1],
  maximumTransactionAmounts: [], maximumPromptAmounts: [{ chainId: 1, asset: 'native', amount: '10' }],
  maximumGasCosts: [], dailySpendingLimits: [{ chainId: 1, asset: 'native', amount: '15' }],
  autopay: { enabled: false, maximumTransactionAmount: '0' },
};
const task = (taskId: string, amount: string) => ({
  taskId, kind: 'native_transfer' as const, chainId: 1,
  account: { type: 'eoa' as const, address: '0x1111111111111111111111111111111111111111' },
  recipient: '0x2222222222222222222222222222222222222222', asset: { kind: 'native' as const }, amount,
});
const request = (...amounts: string[]): PolicyRequest => ({ requestId: 'r1', userId: 'u1', walletAddress: '0x1111111111111111111111111111111111111111', tasks: amounts.map((amount, i) => task(`t${i}`, amount)) });

test('unset prompt and spending limits perform no batch policy check', () => {
  const unrestricted = { ...user, maximumPromptAmounts: [], dailySpendingLimits: [], monthlySpendingLimits: [] };
  assert.deepEqual(evaluateBatchLimits(request('5'), unrestricted), { success: true, reason: 'success', policyId: null });
});

test('one dummy table holds many rows and counts only this user and rolling 24 hours', (t) => {
  const db = dummyTransactionHistory();
  t.after(() => db.close());
  db.insert({ id: 'a', userId: 'u1', walletAddress: '0x1111111111111111111111111111111111111111', chainId: 1, asset: 'native', amount: '4', timestampNs: nowNs - dayNs });
  db.insert({ id: 'old', userId: 'u1', walletAddress: '0x1111111111111111111111111111111111111111', chainId: 1, asset: 'native', amount: '100', timestampNs: nowNs - dayNs - 1n });
  db.insert({ id: 'other', userId: 'u2', walletAddress: '0x1111111111111111111111111111111111111111', chainId: 1, asset: 'native', amount: '100', timestampNs: nowNs });
  db.insert({ id: 'other-wallet', userId: 'u1', walletAddress: '0x2222222222222222222222222222222222222222', chainId: 1, asset: 'native', amount: '100', timestampNs: nowNs });
  assert.deepEqual(evaluateBatchLimits(request('5', '5'), user, db.history, nowNs), { success: true, reason: 'success', policyId: null });
  assert.match(evaluateBatchLimits(request('6', '5'), user, db.history, nowNs).reason, /PROMPT_AMOUNT_LIMIT_EXCEEDED/);
  assert.equal(evaluateBatchLimits(request('6', '5'), user, db.history, nowNs).policyId, 1);
  assert.match(evaluateBatchLimits(request('5', '5'), { ...user, maximumPromptAmounts: [] , dailySpendingLimits: [{ chainId: 1, asset: 'native', amount: '13' }] }, db.history, nowNs).reason, /DAILY_SPENDING_LIMIT_EXCEEDED/);
});

test('daily limit fails closed when transaction history is unavailable', () => {
  assert.match(evaluateBatchLimits(request('1'), user, undefined, nowNs).reason, /DAILY_USAGE_UNAVAILABLE/);
  assert.equal(evaluateBatchLimits(request('1'), user, undefined, nowNs).policyId, 2);
});

test('monthly limit counts the full prompt and only this user’s matching transactions from the past 30 days', (t) => {
  const db = dummyTransactionHistory();
  t.after(() => db.close());
  db.insert({ id: 'boundary', userId: 'u1', walletAddress: '0x1111111111111111111111111111111111111111', chainId: 1, asset: 'native', amount: '4', timestampNs: nowNs - monthNs });
  db.insert({ id: 'inside', userId: 'u1', walletAddress: '0x1111111111111111111111111111111111111111', chainId: 1, asset: 'native', amount: '3', timestampNs: nowNs - 29n * dayNs });
  db.insert({ id: 'outside', userId: 'u1', walletAddress: '0x1111111111111111111111111111111111111111', chainId: 1, asset: 'native', amount: '100', timestampNs: nowNs - monthNs - 1n });
  db.insert({ id: 'future', userId: 'u1', walletAddress: '0x1111111111111111111111111111111111111111', chainId: 1, asset: 'native', amount: '100', timestampNs: nowNs + 1n });
  db.insert({ id: 'other-user', userId: 'u2', walletAddress: '0x1111111111111111111111111111111111111111', chainId: 1, asset: 'native', amount: '100', timestampNs: nowNs });
  db.insert({ id: 'other-wallet', userId: 'u1', walletAddress: '0x2222222222222222222222222222222222222222', chainId: 1, asset: 'native', amount: '100', timestampNs: nowNs });
  db.insert({ id: 'other-chain', userId: 'u1', walletAddress: '0x1111111111111111111111111111111111111111', chainId: 2, asset: 'native', amount: '100', timestampNs: nowNs });
  db.insert({ id: 'other-asset', userId: 'u1', walletAddress: '0x1111111111111111111111111111111111111111', chainId: 1, asset: '0x3333333333333333333333333333333333333333', amount: '100', timestampNs: nowNs });
  const monthly = { ...user, dailySpendingLimits: [], monthlySpendingLimits: [{ chainId: 1, asset: 'native', amount: '17' }] };

  assert.deepEqual(evaluateBatchLimits(request('5', '5'), monthly, db.history, nowNs), { success: true, reason: 'success', policyId: null });
  assert.match(
    evaluateBatchLimits(request('5', '5'), { ...monthly, monthlySpendingLimits: [{ chainId: 1, asset: 'native', amount: '16' }] }, db.history, nowNs).reason,
    /MONTHLY_SPENDING_LIMIT_EXCEEDED/,
  );
});

test('monthly limit fails closed when transaction history is unavailable', () => {
  const monthly = { ...user, dailySpendingLimits: [], monthlySpendingLimits: [{ chainId: 1, asset: 'native', amount: '15' }] };
  assert.match(evaluateBatchLimits(request('1'), monthly, undefined, nowNs).reason, /MONTHLY_USAGE_UNAVAILABLE/);
});

test('monthly limit treats an available table with no matching transactions as zero prior spending', (t) => {
  const db = dummyTransactionHistory();
  t.after(() => db.close());
  const monthly = {
    ...user, maximumPromptAmounts: [], dailySpendingLimits: [],
    monthlySpendingLimits: [{ chainId: 1, asset: 'native', amount: '10' }],
  };

  assert.deepEqual(evaluateBatchLimits(request('5', '5'), monthly, db.history, nowNs), { success: true, reason: 'success', policyId: null });
  assert.match(evaluateBatchLimits(request('6', '5'), monthly, db.history, nowNs).reason, /MONTHLY_SPENDING_LIMIT_EXCEEDED/);
});
