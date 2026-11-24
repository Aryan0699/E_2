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

test('calc_ results are replaced by their value alongside vault placeholders', () => {
  const r = createRehydrator(vault, SCOPE, calcSource([{ name: 'calc_51cf8ee3f4281260', value: 3800 }]));
  assert.equal(
    r('You have <Placeholder_Number1> and <Placeholder_Number2> USDC. Your total is calc_51cf8ee3f4281260 USDC.'),
    'You have 1500 and 2300 USDC. Your total is 3800 USDC.',
  );
});

test('works when the chat has calc_ results but no vault mappings', () => {
  const r = createRehydrator(emptyVault, SCOPE, calcSource([{ name: 'calc_0123456789abcdef', value: 42 }]));
  assert.equal(r('= calc_0123456789abcdef'), '= 42');
});

test('lookup is scoped to the chat being rehydrated', () => {
  const seen: unknown[] = [];
  createRehydrator(vault, SCOPE, calcSource([], seen));
  assert.deepEqual(seen, [SCOPE]);
});

test('unknown or malformed calc_ names stay as they are', () => {
  const r = createRehydrator(vault, SCOPE, calcSource([{ name: 'calc_51cf8ee3f4281260', value: 1 }]));
  assert.equal(r('calc_ffffffffffffffff calc_123 xcalc_51cf8ee3f4281260'), 'calc_ffffffffffffffff calc_123 xcalc_51cf8ee3f4281260');
});

test('without a calc source, behaviour is unchanged', () => {
  const r = createRehydrator(vault, SCOPE);
  assert.equal(r('<Placeholder_Number1> calc_51cf8ee3f4281260'), '1500 calc_51cf8ee3f4281260');
});

test('formatCalcValue hides float noise but keeps real precision', () => {
  assert.equal(formatCalcValue(0.1 + 0.2), '0.3');
  assert.equal(formatCalcValue(3800), '3800');
  assert.equal(formatCalcValue(-1.5), '-1.5');
  assert.equal(formatCalcValue(1234567.891), '1234567.891');
  assert.equal(formatCalcValue(1), '1');
  assert.equal(formatCalcValue(0), '0');
});
