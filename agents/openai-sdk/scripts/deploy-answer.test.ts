import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyDeployAnswer } from '../src/minimal/deploy-answer.js';

test('every yes synonym means deploy', () => {
  for (const a of ['yes', 'Yes!', 'ok', 'okay', 'OK bro', 'correct', 'fine', 'go ahead', 'sure', 'yep', 'lgtm', 'deploy it',
    'yes please', 'alright', 'absolutely', 'do it', 'lesgo', 'haan', 'theek hai', '👍', 'sounds good', 'fine go ahead', 'yes deploy it now']) {
    assert.equal(classifyDeployAnswer(a), 'yes', a);
  }
});
test('no means stop; anything else is left to the model', () => {
  for (const a of ['no', 'nope', "don't deploy", 'not now', 'cancel', 'nahi']) assert.equal(classifyDeployAnswer(a), 'no', a);
  for (const a of ['yes but change the name', 'what is the gas?', 'no yes', '']) assert.equal(classifyDeployAnswer(a), null, a);
});
