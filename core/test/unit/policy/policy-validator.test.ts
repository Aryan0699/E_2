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

test('single-wallet monthly cap covers matching prompt and transaction caps', () => {
  const prompt = validatePolicyLimits({
    ...base, maximumPromptAmounts: [limit('10')], monthlySpendingLimits: [limit('9')],
  });
  assert.equal(prompt.policyId, 28);
  assert.match(prompt.reason, /^MONTHLY_LIMIT_BELOW_PROMPT_LIMIT:/);

  const transaction = validatePolicyLimits({
    ...base, maximumTransactionAmounts: [limit('10')], monthlySpendingLimits: [limit('9')],
  });
  assert.equal(transaction.policyId, 29);
  assert.match(transaction.reason, /^MONTHLY_LIMIT_BELOW_TRANSACTION_LIMIT:/);
  assert.equal(validatePolicyLimits({
    ...base, maximumTransactionAmounts: [limit('10')], maximumPromptAmounts: [limit('10')],
    monthlySpendingLimits: [limit('10')],
  }).success, true);
  assert.equal(validatePolicyLimits({
    ...base, maximumPromptAmounts: [limit('100', 2)], monthlySpendingLimits: [limit('1')],
  }).success, true);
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

test('across-wallet monthly cap covers every wallet daily, prompt and transaction cap', () => {
  const walletAddress = '0x1111111111111111111111111111111111111111';
  const monthly = { ...across, monthlyTransLimitAcrossWallets: [limit('9')] };
  for (const [field, policyId] of [
    ['dailySpendingLimits', 30], ['maximumPromptAmounts', 31], ['maximumTransactionAmounts', 32],
  ] as const) {
    const result = validateAcrossWalletLimits(monthly, [{ walletAddress, policy: { ...base, [field]: [limit('10')] } }]);
    assert.equal(result.policyId, policyId);
    assert.match(result.reason, new RegExp(walletAddress));
  }
  assert.equal(validateAcrossWalletLimits(monthly, [
    { walletAddress, policy: { ...base, maximumPromptAmounts: [limit('9')] } },
    { walletAddress: '0x2222222222222222222222222222222222222222', policy: { ...base, dailySpendingLimits: [limit('100', 2)] } },
  ]).success, true);
});


test('daily across-wallet cap covers each wallet daily, prompt and transaction cap', () => {
  const walletAddress = '0x1111111111111111111111111111111111111111';
  const shared = { ...across, dailyTransLimitAcrossWallets: [limit('10')] };
  for (const [field, policyId, code] of [
    ['dailySpendingLimits', 33, 'DAILY_ACROSS_WALLETS_LIMIT_BELOW_WALLET_DAILY_LIMIT'],
    ['maximumPromptAmounts', 34, 'DAILY_ACROSS_WALLETS_LIMIT_BELOW_WALLET_PROMPT_LIMIT'],
    ['maximumTransactionAmounts', 35, 'DAILY_ACROSS_WALLETS_LIMIT_BELOW_WALLET_TRANSACTION_LIMIT'],
  ] as const) {
    const wallet = { walletAddress, policy: { ...base, [field]: [limit('11')] } };
    const result = validateAcrossWalletLimits(shared, [wallet]);
    assert.equal(result.policyId, policyId);
    assert.match(result.reason, new RegExp(`^${code}:`));
    assert.match(result.reason, new RegExp(walletAddress));
    assert.equal(validateAcrossWalletLimits({ ...shared, dailyTransLimitAcrossWallets: [limit('11')] }, [wallet]).success, true);
  }
});

test('monthly across-wallet cap covers each wallet monthly cap', () => {
  const walletAddress = '0x2222222222222222222222222222222222222222';
  const wallet = { walletAddress, policy: { ...base, monthlySpendingLimits: [limit('21')] } };
  const result = validateAcrossWalletLimits({ ...across, monthlyTransLimitAcrossWallets: [limit('20')] }, [wallet]);
  assert.equal(result.policyId, 36);
  assert.match(result.reason, /^MONTHLY_ACROSS_WALLETS_LIMIT_BELOW_WALLET_MONTHLY_LIMIT:/);
  assert.match(result.reason, new RegExp(walletAddress));
  assert.equal(validateAcrossWalletLimits({ ...across, monthlyTransLimitAcrossWallets: [limit('21')] }, [wallet]).success, true);
});

test('new cross-wallet comparisons match chain and asset, and skip absent caps', () => {
  const walletAddress = '0x1111111111111111111111111111111111111111';
  const token = '0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa';
  const wallet = { walletAddress, policy: { ...base,
    dailySpendingLimits: [limit('11', 1, token)],
    monthlySpendingLimits: [limit('21', 1, token)],
  } };
  const shared = { ...across,
    dailyTransLimitAcrossWallets: [limit('10', 1, token.toLowerCase())],
    monthlyTransLimitAcrossWallets: [limit('20', 1, token.toLowerCase())],
  };
  assert.equal(validateAcrossWalletLimits(shared, [wallet]).policyId, 33);
  assert.equal(validateAcrossWalletLimits({ ...shared, dailyTransLimitAcrossWallets: [limit('11', 1, token.toLowerCase())] }, [wallet]).policyId, 36);
  assert.equal(validateAcrossWalletLimits({ ...across,
    dailyTransLimitAcrossWallets: [limit('1', 2, token), limit('1', 1, 'native')],
    monthlyTransLimitAcrossWallets: [limit('1', 2, token), limit('1', 1, 'native')],
  }, [wallet]).success, true);
  assert.equal(validateAcrossWalletLimits(across, [wallet]).success, true);
});
