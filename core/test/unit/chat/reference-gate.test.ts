import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { createRehydrator } from '../../../src/chat/rehydrate.js';
import { createReferenceGate, formatCalcArg } from '../../../src/chat/reference-gate.js';
import { createVaultContainer } from '../../../src/container.js';
import { StaticKeyProvider, tempDir, testConfig, testLogger } from '../../helpers.js';

const ALICE = { userId: 'alice', chatSessionId: 'chat-a' };
const BOB = { userId: 'bob', chatSessionId: 'chat-b' };
const ADDRESS = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';

function setup(t: Parameters<typeof tempDir>[0]) {
  const config = testConfig({ VAULT_DB_PATH: path.join(tempDir(t), 'private', 'vault.db') });
  const container = createVaultContainer(config, testLogger(config), { keyProvider: new StaticKeyProvider() });
  t.after(() => container.close());
  const vault = container.vault;
  vault.resolveMappings([
    { userId: 'alice', sessionId: 'chat-a', promptId: 'p1', source: 'USER', category: 'public_address', normalizedValue: ADDRESS },
    { userId: 'alice', sessionId: 'chat-a', promptId: 'p1', source: 'USER', category: 'number', normalizedValue: '5' },
    { userId: 'alice', sessionId: 'chat-a', promptId: 'p1', source: 'USER', category: 'contact_name', normalizedValue: 'mom' },
  ]);
  return { vault, gate: createReferenceGate({ vault }) };
}

test('tool arguments read saved placeholders without writing a resolution row', async (t) => {
  const { vault, gate } = setup(t);
  assert.deepEqual(await gate.resolveArgs({ to: '<Placeholder_Public_address1>', amount: '<Placeholder_Number1>' }, ALICE),
    { ok: true, args: { to: ADDRESS, amount: '5' } });
  assert.deepEqual(vault.countRows(), { placeholders: 3, session_placeholder_counters: 3 });
  assert.equal((await gate.resolveArgs({ to: '<Placeholder_Public_address1>' }, BOB)).ok, false);
  assert.deepEqual(await gate.resolveArgs({ to: '<Placeholder_Public_address9>' }, ALICE),
    { ok: false, code: 'REFERENCE_NOT_FOUND', message: '<Placeholder_Public_address9> is not a known reference in this chat.' });
});

test('phonebook address uses the same public-address counter and is dereferenced', async (t) => {
  const { vault, gate } = setup(t);
  const name = vault.addPhonebookAddress({ userId: 'alice', sessionId: 'chat-a', source: 'USER' }, ADDRESS, ADDRESS);
  assert.equal(name, '<Placeholder_Public_address2>');
  assert.deepEqual(await gate.resolveArgs({ to: name }, ALICE), { ok: true, args: { to: ADDRESS.toLowerCase() } });
  assert.equal(createRehydrator(vault, ALICE)(name), ADDRESS.toLowerCase());
  assert.equal(createRehydrator(vault, BOB)(name), name);
});

test('new contact-name placeholders require phonebook resolution before tool use', async (t) => {
  const { gate } = setup(t);
  assert.deepEqual(await gate.resolveArgs({ to: '<Placeholder_ContactName1>' }, ALICE), {
    ok: false, code: 'CONTACT_NEEDS_RESOLUTION',
    message: '<Placeholder_ContactName1> is a contact name. Call resolve to look it up in the phonebook first.',
  });
});

test('detected names cannot be used as a recipient without user input', async (t) => {
  const { vault, gate } = setup(t);
  vault.resolveMappings([{ userId: 'alice', sessionId: 'chat-a', promptId: 'p2', source: 'USER',
    category: 'person_name', normalizedValue: 'adarsh3' }]);
  assert.deepEqual(await gate.resolveArgs({ to: '<Placeholder_PersonName1>' }, ALICE), {
    ok: false, code: 'NAME_NEEDS_INPUT',
    message: '<Placeholder_PersonName1> is a detected name, not a saved contact. Ask the user for an ENS name or wallet address.',
  });
});

test('unclassified hex values cannot be used as addresses', async (t) => {
  const { vault, gate } = setup(t);
  vault.resolveMappings([{ userId: 'alice', sessionId: 'chat-a', promptId: 'p2', source: 'USER',
    category: 'unclassified_value', normalizedValue: '0xAbcdefabcdefabcdefabcdefabcdefabcdefabcd' }]);
  assert.deepEqual(await gate.resolveArgs({ to: '<Placeholder_Unclassified_Value1>' }, ALICE), {
    ok: false, code: 'UNCLASSIFIED_VALUE',
    message: '<Placeholder_Unclassified_Value1> is not a verified address. Ask the user for a valid wallet address.',
  });
});

test('external attachment placeholders stay scoped to the owner and can be used by tools', async (t) => {
  const { vault, gate } = setup(t);
  const externalAddress = '0x1111111111111111111111111111111111111111';
  vault.resolveMappings([{ userId: 'alice', sessionId: 'chat-a', promptId: 'attachment', source: 'EXTERNAL',
    category: 'public_address', normalizedValue: externalAddress }]);
  const placeholder = '<Placeholder_Public_address2>';
  assert.deepEqual(await gate.resolveArgs({ to: placeholder }, ALICE), { ok: true, args: { to: externalAddress } });
  assert.equal((await gate.resolveArgs({ to: placeholder }, BOB)).ok, false);
  assert.equal(createRehydrator(vault, ALICE)(placeholder), externalAddress);
  assert.equal(await gate.maskOutput(`to ${externalAddress}`, ALICE), `to ${placeholder}`);
});

test('tool output masks known addresses for the model', async (t) => {
  const { gate } = setup(t);
  assert.equal(await gate.maskOutput(`to ${ADDRESS.toLowerCase()}`, ALICE), 'to <Placeholder_Public_address1>');
  assert.equal(await gate.maskOutput(`to ${ADDRESS}`, BOB), `to ${ADDRESS}`);
});

test('tool output masks known addresses inside padded topics and calldata', async (t) => {
  const { gate } = setup(t);
  const bare = ADDRESS.slice(2);
  const topic = `0x000000000000000000000000${bare.toLowerCase()}`;
  assert.equal(await gate.maskOutput(topic, ALICE), '0x000000000000000000000000<Placeholder_Public_address1>');
  const calldata = `0xa9059cbb000000000000000000000000${bare}${'0'.repeat(63)}1`;
  assert.equal(await gate.maskOutput(calldata, ALICE), `0xa9059cbb000000000000000000000000<Placeholder_Public_address1>${'0'.repeat(63)}1`);
  // Same 40 hex inside a longer unrelated hex value is left alone.
  const unrelated = `0x1${bare}`;
  assert.equal(await gate.maskOutput(unrelated, ALICE), unrelated);
});

test('calculator results and vault numbers both resolve as decimals', async (t) => {
  const { vault, gate } = setup(t);
  const calcRef = vault.saveNumberPlaceholder({ userId: 'alice', sessionId: 'chat-a', source: 'USER' }, formatCalcArg(0.1 + 0.2)!);
  assert.equal(calcRef, '<Placeholder_Number2>');
  assert.deepEqual(await gate.resolveArgs({ x: calcRef, y: '<Placeholder_Number1>' }, ALICE),
    { ok: true, args: { x: '0.3', y: '5' } });
  assert.equal(createRehydrator(vault, ALICE)(`x=${calcRef}`), 'x=0.3');
  assert.equal(formatCalcArg(Infinity), null);
});
