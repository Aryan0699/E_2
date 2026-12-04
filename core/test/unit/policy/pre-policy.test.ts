import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluatePrePolicy, type PhoneBook, type PolicyRequest, type UserConfigurables } from '../../../src/policy/index.js';

const alice = '0x1111111111111111111111111111111111111111';
const bob = '0x2222222222222222222222222222222222222222';
const blocked = '0x3333333333333333333333333333333333333333';

const config: UserConfigurables = {
  version: '1',
  supportedOperations: ['native_transfer', 'erc20_transfer'],
  allowedChains: [11155111],
  maximumTransactionAmounts: [{ chainId: 11155111, asset: 'native', amount: '100' }],
  maximumGasCosts: [],
  dailySpendingLimits: [],
  autopay: { enabled: false, maximumTransactionAmount: '0' },
};

const phoneBook: PhoneBook = {
  version: '1',
  blocked: [{ address: blocked, reason: 'user block' }],
};

function request(recipient = bob, amount = '100'): PolicyRequest {
  return {
    requestId: 'r1',
    userId: 'u1',
    walletAddress: alice,
    tasks: [
      {
        taskId: 't1',
        kind: 'native_transfer',
        chainId: 11155111,
        account: { type: 'eoa', address: alice },
        recipient,
        asset: { kind: 'native' },
        amount,
      },
    ],
  };
}

test('returns true and success for an unblocked recipient at the exact transaction limit', () => {
  const input = request();
  const before = structuredClone(input);
  const result = evaluatePrePolicy(input, config, phoneBook);
  assert.deepEqual(result, { success: true, reason: 'success', policyId: null });
  assert.deepEqual(input, before);
});

test('allows any valid recipient that is not blocked', () => {
  const result = evaluatePrePolicy(request('0x4444444444444444444444444444444444444444'), config, phoneBook);
  assert.deepEqual(result, { success: true, reason: 'success', policyId: null });
});

test('blocked recipient overrides all other decisions', () => {
  const result = evaluatePrePolicy(request(blocked, '101'), config, phoneBook);
  assert.equal(result.success, false);
  assert.match(result.reason, /^\[t1\] RECIPIENT_BLOCKED/);
  assert.equal(result.policyId, 12);
  assert.doesNotMatch(result.reason, /TRANSACTION_LIMIT_EXCEEDED/);
});

test('blocked recipient is checked before operation and chain settings', () => {
  const input = request(blocked);
  const result = evaluatePrePolicy(input, { ...config, supportedOperations: ['erc20_transfer'], allowedChains: [1] }, phoneBook);
  assert.equal(result.success, false);
  assert.match(result.reason, /RECIPIENT_BLOCKED/);
});

test('returns false when amount exceeds the user limit', () => {
  const result = evaluatePrePolicy(request(bob, '101'), config, phoneBook);
  assert.equal(result.success, false);
  assert.match(result.reason, /TRANSACTION_LIMIT_EXCEEDED/);
  assert.equal(result.policyId, 13);
});

test('supports simple and kernel accounts; autopay enforcement is inactive', () => {
  for (const type of ['simple', 'kernel'] as const) {
    const input = request();
    const task = { ...input.tasks[0]!, account: { type, address: alice } };
    assert.deepEqual(evaluatePrePolicy({ ...input, tasks: [task] }, config, phoneBook), {
      success: true,
      reason: 'success',
      policyId: null,
    });
  }
  const input = request();
  const task = { ...input.tasks[0]!, autopay: { requested: true as const, permissionId: 'p1' } };
  const enabled = { ...config, autopay: { enabled: true, maximumTransactionAmount: '100' } };
  const result = evaluatePrePolicy({ ...input, tasks: [task] }, enabled, phoneBook);
  assert.deepEqual(result, { success: true, reason: 'success', policyId: null });
});

test('one blocked task denies the complete multi-task request', () => {
  const input = request();
  const second = { ...input.tasks[0]!, taskId: 't2', recipient: blocked };
  const result = evaluatePrePolicy({ ...input, tasks: [input.tasks[0]!, second] }, config, phoneBook);
  assert.equal(result.success, false);
  assert.match(result.reason, /\[t2\] RECIPIENT_BLOCKED/);
});
