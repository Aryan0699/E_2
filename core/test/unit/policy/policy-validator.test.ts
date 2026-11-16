import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validatePolicyLimits } from '../../../src/policy/policy_validator.js';
import type { UserConfigurables } from '../../../src/policy/policy.types.js';

const limit = (amount: string, chainId = 1, asset = 'native') => ({ chainId, asset, amount });
const base: UserConfigurables = {
  version: '1', supportedOperations: ['native_transfer'], allowedChains: [1],
  maximumTransactionAmounts: [], maximumPromptAmounts: [], maximumGasCosts: [],
  dailySpendingLimits: [], monthlySpendingLimits: [],
  autopay: { enabled: false, maximumTransactionAmount: '0' },
};

test('rejects a transaction cap greater than the matching prompt cap', () => {
  const result = validatePolicyLimits({
    ...base,
    maximumTransactionAmounts: [limit('11')],
    maximumPromptAmounts: [limit('10')],
  });
  assert.equal(result.success, false);
  assert.match(result.reason, /^TRANSACTION_LIMIT_EXCEEDS_PROMPT_LIMIT:/);
  assert.equal(result.policyId, 15);
});

test('rejects a prompt cap greater than the matching daily cap', () => {
  const result = validatePolicyLimits({
    ...base,
    maximumTransactionAmounts: [limit('5')],
    maximumPromptAmounts: [limit('11')],
    dailySpendingLimits: [limit('10')],
  });
  assert.equal(result.success, false);
  assert.match(result.reason, /^PROMPT_LIMIT_EXCEEDS_DAILY_LIMIT:/);
  assert.equal(result.policyId, 16);
});

test('rejects a transaction cap greater than the daily cap when no prompt cap matches', () => {
  const result = validatePolicyLimits({
    ...base,
    maximumTransactionAmounts: [limit('11')],
    maximumPromptAmounts: [limit('1', 2)],
    dailySpendingLimits: [limit('10')],
  });
  assert.equal(result.success, false);
  assert.match(result.reason, /^TRANSACTION_LIMIT_EXCEEDS_DAILY_LIMIT:/);
  assert.equal(result.policyId, 17);
});

test('equal caps pass and comparisons are scoped to the same chain and asset', () => {
  assert.deepEqual(validatePolicyLimits({
    ...base,
    maximumTransactionAmounts: [limit('10')],
    maximumPromptAmounts: [limit('10')],
    dailySpendingLimits: [limit('10')],
  }), { success: true, reason: 'success', policyId: null });

  assert.deepEqual(validatePolicyLimits({
    ...base,
    maximumTransactionAmounts: [limit('100', 1, 'native')],
    maximumPromptAmounts: [limit('1', 2, 'native')],
    dailySpendingLimits: [limit('1', 1, '0x3333333333333333333333333333333333333333')],
  }), { success: true, reason: 'success', policyId: null });
});

test('token address matching is case insensitive and missing caps are not invented', () => {
  const token = '0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa';
  const result = validatePolicyLimits({
    ...base,
    maximumTransactionAmounts: [limit('11', 1, token)],
    maximumPromptAmounts: [limit('10', 1, token.toLowerCase())],
  });
  assert.match(result.reason, /^TRANSACTION_LIMIT_EXCEEDS_PROMPT_LIMIT:/);
  assert.deepEqual(validatePolicyLimits({ ...base, maximumTransactionAmounts: [limit('100')] }), { success: true, reason: 'success', policyId: null });
});
