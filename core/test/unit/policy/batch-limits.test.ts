import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateBatchLimits, type PolicyRequest, type UserConfigurables } from '../../../src/policy/index.js';
import { dummyTransactionHistory } from './transaction-history.fixture.js';

const nowNs = 1_800_000_000_000_000_000n;
const dayNs = 86_400_000_000_000n;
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
const request = (...amounts: string[]): PolicyRequest => ({ requestId: 'r1', userId: 'u1', tasks: amounts.map((amount, i) => task(`t${i}`, amount)) });

test('one dummy table holds many rows and counts only this user and rolling 24 hours', (t) => {
  const db = dummyTransactionHistory();
  t.after(() => db.close());
  db.insert({ id: 'a', userId: 'u1', chainId: 1, asset: 'native', amount: '4', timestampNs: nowNs - dayNs });
  db.insert({ id: 'old', userId: 'u1', chainId: 1, asset: 'native', amount: '100', timestampNs: nowNs - dayNs - 1n });
  db.insert({ id: 'other', userId: 'u2', chainId: 1, asset: 'native', amount: '100', timestampNs: nowNs });
  assert.deepEqual(evaluateBatchLimits(request('5', '5'), user, db.history, nowNs), { success: true, reason: 'success' });
  assert.match(evaluateBatchLimits(request('6', '5'), user, db.history, nowNs).reason, /PROMPT_AMOUNT_LIMIT_EXCEEDED/);
  assert.match(evaluateBatchLimits(request('5', '5'), { ...user, maximumPromptAmounts: [] , dailySpendingLimits: [{ chainId: 1, asset: 'native', amount: '13' }] }, db.history, nowNs).reason, /DAILY_SPENDING_LIMIT_EXCEEDED/);
});

test('daily limit fails closed when transaction history is unavailable', () => {
  assert.match(evaluateBatchLimits(request('1'), user, undefined, nowNs).reason, /DAILY_USAGE_UNAVAILABLE/);
});
