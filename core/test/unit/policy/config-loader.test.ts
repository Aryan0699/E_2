import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePhoneBook, parseUserConfigurables, PolicyConfigError } from '../../../src/policy/index.js';

test('loads valid user configuration and rejects invalid unsigned limits', () => {
  const valid = {
    version: '1',
    supportedOperations: ['native_transfer'],
    allowedChains: [1],
    maximumTransactionAmounts: [],
    maximumGasCosts: [],
    dailySpendingLimits: [],
    autopay: { enabled: false, maximumTransactionAmount: '0' },
  };
  assert.equal(parseUserConfigurables(valid).allowedChains[0], 1);
  assert.deepEqual(parseUserConfigurables(valid).monthlySpendingLimits, []);
  assert.throws(
    () => parseUserConfigurables({ ...valid, maximumGasCosts: [{ chainId: 1, amount: '-1' }] }),
    PolicyConfigError,
  );
});

test('monthly limits accept unsigned amounts and reject duplicate chain-and-asset entries', () => {
  const valid = {
    version: '1', supportedOperations: ['native_transfer'], allowedChains: [1],
    maximumTransactionAmounts: [], maximumGasCosts: [], dailySpendingLimits: [],
    monthlySpendingLimits: [{ chainId: 1, asset: 'native', amount: '100' }],
    autopay: { enabled: false, maximumTransactionAmount: '0' },
  };
  assert.equal(parseUserConfigurables(valid).monthlySpendingLimits?.[0]?.amount, '100');
  assert.throws(() => parseUserConfigurables({ ...valid, monthlySpendingLimits: [{ chainId: 1, asset: 'native', amount: '-1' }] }), PolicyConfigError);
  assert.throws(() => parseUserConfigurables({ ...valid, monthlySpendingLimits: [...valid.monthlySpendingLimits, ...valid.monthlySpendingLimits] }), PolicyConfigError);
});

test('blocked-address configuration rejects duplicate entries', () => {
  const address = '0x1111111111111111111111111111111111111111';
  const book = {
    version: '1',
    blocked: [{ address, reason: 'blocked wins' }],
  };
  assert.equal(parsePhoneBook(book).blocked.length, 1);
  assert.throws(() => parsePhoneBook({ ...book, blocked: [...book.blocked, ...book.blocked] }), PolicyConfigError);
});
