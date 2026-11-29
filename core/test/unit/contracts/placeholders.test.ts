import assert from 'node:assert/strict';
import { test } from 'node:test';

import { alignPlaceholders, fillPlaceholders } from '../../../src/contracts/pipeline.js';

test('placeholder values are recovered by aligning the model-written args with the gate-resolved args', () => {
  const unresolved = { spec: { name: 'Fee (<Number1>) Coin', extra_requirements: [{ text: '<Number2>% tax to owner', quote: '<Number2>% tax' }] }, chainId: 1 };
  const resolved = { spec: { name: 'Fee (1.5) Coin', extra_requirements: [{ text: '2% tax to owner', quote: '2% tax' }] }, chainId: 1 };
  assert.deepEqual(alignPlaceholders(unresolved, resolved), { '<Number1>': '1.5', '<Number2>': '2' });
});

test('filling reports placeholders that were never resolved instead of sending them on', () => {
  const { value, missing } = fillPlaceholders({ text: 'goal <Number1> ETH in <Number3> days' }, { '<Number1>': '10' });
  assert.equal(value.text, 'goal 10 ETH in <Number3> days');
  assert.deepEqual([...missing], ['<Number3>']);
});
