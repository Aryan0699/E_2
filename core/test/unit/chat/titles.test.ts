import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanTitle, MAX_TITLE_CHARS } from '../../../src/chat/titles.js';

test('titles become one clean line and keep placeholders', () => {
  assert.equal(cleanTitle('  **Send**  0.1 ETH\nto <Contact_1>.  '), 'Send 0.1 ETH to <Contact_1>');
  assert.equal(cleanTitle('"Check balance"'), 'Check balance');
  assert.equal(cleanTitle('a b​c'), 'a b c');
});

test('empty or non-text titles are ignored, and long ones are cut', () => {
  assert.equal(cleanTitle(''), null);
  assert.equal(cleanTitle('  ...  '), null);
  assert.equal(cleanTitle(42), null);
  const long = cleanTitle('word '.repeat(40))!;
  assert.equal(long.length <= MAX_TITLE_CHARS, true);
  assert.ok(long.endsWith('…'));
});
