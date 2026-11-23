import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateAcrossWalletLimits, validatePolicyLimits } from '../../../src/policy/policy_validator.js';
import type { AcrossWalletLimits, UserConfigurables } from '../../../src/policy/policy.types.js';

const limit = (amount: string, chainId = 1, asset = 'native') => ({ chainId, asset, amount });
const base: UserConfigurables = {
  version: '1', supportedOperations: ['native_transfer'], allowedChains: [1],
  maximumTransactionAmounts: [], maximumPromptAmounts: [], maximumGasCosts: [],
  dailySpendingLimits: [], monthlySpendingLimits: [],
  autopay: { enabled: false, maximumTransactionAmount: '0' },
};
const across: AcrossWalletLimits = {
  version: '1', dailyTransLimitAcrossWallets: [], monthlyTransLimitAcrossWallets: [],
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

test('single-wallet monthly cap must cover a matching daily cap', () => {
  assert.deepEqual(validatePolicyLimits({
    ...base, dailySpendingLimits: [limit('20')], monthlySpendingLimits: [limit('19')],
  }), {
    success: false,
    reason: 'MONTHLY_LIMIT_BELOW_DAILY_LIMIT: The monthly limit for 1:native is less than the daily limit.',
    policyId: 26,
  });
  assert.deepEqual(validatePolicyLimits({
    ...base, dailySpendingLimits: [limit('20')], monthlySpendingLimits: [limit('20')],
  }), { success: true, reason: 'success', policyId: null });
});

test('single-wallet monthly comparison matches chain and token case-insensitively', () => {
  const token = '0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa';
  assert.equal(validatePolicyLimits({
    ...base, dailySpendingLimits: [limit('20', 1, token)],
    monthlySpendingLimits: [limit('19', 1, token.toLowerCase())],
  }).policyId, 26);
  assert.equal(validatePolicyLimits({
    ...base, dailySpendingLimits: [limit('20', 1, token)],
    monthlySpendingLimits: [limit('1', 2, token), limit('1', 1, 'native')],
  }).success, true);
  assert.equal(validatePolicyLimits({ ...base, dailySpendingLimits: [limit('20')] }).success, true);
});

test('across-wallet monthly cap must cover a matching daily cap', () => {
  assert.deepEqual(validateAcrossWalletLimits({
    ...across, dailyTransLimitAcrossWallets: [limit('20')], monthlyTransLimitAcrossWallets: [limit('19')],
  }), {
    success: false,
    reason: 'MONTHLY_ACROSS_WALLETS_LIMIT_BELOW_DAILY_LIMIT: The monthly across-wallet limit for 1:native is less than the daily across-wallet limit.',
    policyId: 27,
  });
  assert.deepEqual(validateAcrossWalletLimits({
    ...across, dailyTransLimitAcrossWallets: [limit('20')], monthlyTransLimitAcrossWallets: [limit('20')],
  }), { success: true, reason: 'success', policyId: null });
});

test('across-wallet monthly comparison matches chain and token case-insensitively', () => {
  const token = '0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa';
  assert.equal(validateAcrossWalletLimits({
    ...across, dailyTransLimitAcrossWallets: [limit('20', 1, token)],
    monthlyTransLimitAcrossWallets: [limit('19', 1, token.toLowerCase())],
  }).policyId, 27);
  assert.equal(validateAcrossWalletLimits({
    ...across, dailyTransLimitAcrossWallets: [limit('20', 1, token)],
    monthlyTransLimitAcrossWallets: [limit('1', 2, token), limit('1', 1, 'native')],
  }).success, true);
  assert.equal(validateAcrossWalletLimits({ ...across, dailyTransLimitAcrossWallets: [limit('20')] }).success, true);
});
