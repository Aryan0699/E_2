import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRehydrator, type PlaceholderSource } from '../../../src/chat/rehydrate.js';

const SCOPE = { userId: 'u1', chatSessionId: 's1' };

const vault = {
  listMappings: () => [
    { placeholder_name: '<Placeholder_Number1>', placeholder_value: '1500', source: 'USER', wallet_address: null },
    { placeholder_name: '<Placeholder_Number2>', placeholder_value: '2300', source: 'USER', wallet_address: null },
    { placeholder_name: '<Placeholder_Number3>', placeholder_value: '3800', source: 'USER', wallet_address: null },
  ],
} as unknown as PlaceholderSource;

const emptyVault = { listMappings: () => [] } as unknown as PlaceholderSource;

test('calculator results (<Placeholder_NumberN>) are replaced by their value alongside vault placeholders', () => {
  const r = createRehydrator(vault, SCOPE);
  assert.equal(
    r('You have <Placeholder_Number1> and <Placeholder_Number2> USDC. Your total is <Placeholder_Number3> USDC.'),
    'You have 1500 and 2300 USDC. Your total is 3800 USDC.',
  );
});

test('empty vault leaves text unchanged', () => {
  const r = createRehydrator(emptyVault, SCOPE);
  assert.equal(r('= <Placeholder_Number1>'), '= <Placeholder_Number1>');
});

test('old calc_ names are not rehydrated', () => {
  const r = createRehydrator(vault, SCOPE);
  assert.equal(r('total calc_51cf8ee3f4281260'), 'total calc_51cf8ee3f4281260');
});

test('unknown or malformed placeholders stay as they are', () => {
  const r = createRehydrator(vault, SCOPE);
  assert.equal(
    r('<Placeholder_Number9> <Placeholder_Number0> <placeholder_number3> Placeholder_Number3'),
    '<Placeholder_Number9> <Placeholder_Number0> <placeholder_number3> Placeholder_Number3',
  );
});
