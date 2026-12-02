// The clarification loop: a question the pipeline must not pass on to the user, because the value it asks for is
// already in the request -- hidden behind a placeholder, replaced by a stand-in, or answered earlier in this run.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { alreadyAnswered, asksForRedactedValue } from '../../../src/contracts/rag.js';
import { redactForLlm } from '../../../src/contracts/surrogates.js';

const STAND_IN = 'Send the fee to 0x00000000000000000000000000000000000000000000000000000000005afe0001 every month';

test('asksForRedactedValue: a stand-in is a known value, not a gap', () => {
  const redacted = 'Pay Value1 from the vault at 0x000000000000000000000000000000005afe0001.';
  assert.ok(asksForRedactedValue('What address should receive the payment?', redacted));
  assert.ok(asksForRedactedValue('Please provide the recipient wallet.', redacted));
  assert.ok(asksForRedactedValue('What should the token be called?', redacted));
  // Nothing was redacted: a genuinely missing value must still be asked for.
  const plain = 'A vault that pays someone every month.';
  assert.ok(!asksForRedactedValue('What address should receive the payment?', plain));
  assert.ok(!asksForRedactedValue('What should the token be called?', plain));
  // Not a question about an identity at all.
  assert.ok(!asksForRedactedValue('Should the owner be able to pause transfers?', redacted));
  assert.ok(!asksForRedactedValue('What happens if the goal is not reached?', redacted));
});

test('alreadyAnswered: the same question is never asked twice in one run', () => {
  const text = [
    'Build me an escrow.',
    'Clarification. Question: Should the buyer or the seller be able to cancel the order?',
    'Answer (authoritative): the buyer',
  ].join('\n');
  assert.ok(alreadyAnswered('Should the buyer or the seller be able to cancel the order?', text));
  assert.ok(alreadyAnswered('Who can cancel the order, buyer or seller?', text));
  assert.ok(!alreadyAnswered('What happens to the funds after a cancellation?', text));
  assert.ok(!alreadyAnswered('Should the buyer be able to cancel the order?', 'Build me an escrow.'));
});

test('redaction keeps token identity and ordinary sentences intact', () => {
  // "Only Shreya can withdraw" used to redact the proper name "Only Shreya", rewriting the requirement itself.
  const { text, plan } = redactForLlm('Only Shreya can withdraw from the vault.');
  assert.equal(text, 'Only Shreya can withdraw from the vault.');
  assert.equal(plan.restore.length, 0);
  // A name the user gave for the token is public data by this module's policy, so it is not replaced.
  const token = redactForLlm('Create a token called Nova Coin with symbol NVA.');
  assert.ok(token.text.includes('Nova Coin'), token.text);
  // A person or company name in an ordinary position still is.
  const person = redactForLlm('Pay Meera Kapoor every month.');
  assert.ok(!person.text.includes('Meera Kapoor'), person.text);
  assert.equal(person.plan.restore[0]?.real, 'Meera Kapoor');
});

test('addresses are replaced by a stand-in and the real value stays out of the plan payload', () => {
  const { text, plan } = redactForLlm(STAND_IN.replace(/0x0+5afe0001/, '0x1234567890AbcdEF1234567890aBcdef12345678'));
  assert.ok(!text.includes('1234567890'), text);
  assert.equal(plan.restore.length, 1);
  assert.equal(plan.restore[0]?.kind, 'address');
});

test('numeric placeholders produce bindings the generator can write in code', () => {
  const { text, plan } = redactForLlm('Charge a <Placeholder_Number7>% fee.', { '<Placeholder_Number7>': '2' });
  // The value never appears in the text; the identifier travels in bindings for the service's compiler and tests.
  assert.ok(!text.includes('2%'), text);
  assert.deepEqual(plan.bindings, [{ token: '<Placeholder_Number7>', identifier: 'PH_NUMBER_7', value: '2' }]);
});
