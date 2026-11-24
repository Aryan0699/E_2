import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRehydrator, formatCalcValue, type CalcResultSource, type PlaceholderSource } from '../../../src/chat/rehydrate.js';

const SCOPE = { userId: 'u1', chatSessionId: 's1' };

const vault = {
  listMappings: () => [
    { placeholder_name: '<Placeholder_Number1>', placeholder_value: '1500', source: 'USER' },
    { placeholder_name: '<Placeholder_Number2>', placeholder_value: '2300', source: 'USER' },
  ],
  listResolutions: () => [],
} as unknown as PlaceholderSource;

const emptyVault = { listMappings: () => [], listResolutions: () => [] } as unknown as PlaceholderSource;

function calcSource(rows: { name: string; value: number }[], seen: unknown[] = []): CalcResultSource {
  return { listCalcResults: (scope) => (seen.push(scope), rows) };
}

test('calculator results (<Placeholder_NumberN>) are replaced by their value alongside vault placeholders', () => {
  const r = createRehydrator(vault, SCOPE, calcSource([{ name: '<Placeholder_Number3>', value: 3800 }]));
  assert.equal(
    r('You have <Placeholder_Number1> and <Placeholder_Number2> USDC. Your total is <Placeholder_Number3> USDC.'),
    'You have 1500 and 2300 USDC. Your total is 3800 USDC.',
  );
});

test('works when the chat has calculator results but no vault mappings', () => {
  const r = createRehydrator(emptyVault, SCOPE, calcSource([{ name: '<Placeholder_Number1>', value: 42 }]));
  assert.equal(r('= <Placeholder_Number1>'), '= 42');
});

test('calculator results are shown formatted (float noise removed)', () => {
  const r = createRehydrator(emptyVault, SCOPE, calcSource([{ name: '<Placeholder_Number4>', value: 0.1 + 0.2 }]));
  assert.equal(r('<Placeholder_Number4>'), '0.3');
});

test('if a name were ever in both, the vault value wins', () => {
  const r = createRehydrator(vault, SCOPE, calcSource([{ name: '<Placeholder_Number1>', value: 9 }]));
  assert.equal(r('<Placeholder_Number1>'), '1500');
});

test('old calc_ names are no longer rehydrated', () => {
  const r = createRehydrator(vault, SCOPE, calcSource([{ name: 'calc_51cf8ee3f4281260', value: 1 }]));
  assert.equal(r('total calc_51cf8ee3f4281260'), 'total calc_51cf8ee3f4281260');
});

test('lookup is scoped to the chat being rehydrated', () => {
  const seen: unknown[] = [];
  createRehydrator(vault, SCOPE, calcSource([], seen));
  assert.deepEqual(seen, [SCOPE]);
});

test('unknown or malformed placeholders stay as they are', () => {
  const r = createRehydrator(vault, SCOPE, calcSource([{ name: '<Placeholder_Number3>', value: 1 }]));
  assert.equal(
    r('<Placeholder_Number9> <Placeholder_Number0> <placeholder_number3> Placeholder_Number3'),
    '<Placeholder_Number9> <Placeholder_Number0> <placeholder_number3> Placeholder_Number3',
  );
});

test('without a calc source, behaviour is unchanged', () => {
  const r = createRehydrator(vault, SCOPE);
  assert.equal(r('<Placeholder_Number1> <Placeholder_Number3>'), '1500 <Placeholder_Number3>');
});

test('formatCalcValue hides float noise but keeps real precision', () => {
  assert.equal(formatCalcValue(0.1 + 0.2), '0.3');
  assert.equal(formatCalcValue(3800), '3800');
  assert.equal(formatCalcValue(-1.5), '-1.5');
  assert.equal(formatCalcValue(1234567.891), '1234567.891');
  assert.equal(formatCalcValue(1), '1');
  assert.equal(formatCalcValue(0), '0');
});
