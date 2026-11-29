// The "Shreya Coin" fix: in a contract's name/symbol, a firewall placeholder becomes the user's original words.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createReferenceGate, type ReferenceVault } from '../../../src/chat/reference-gate.js';
import type { MappingRow } from '../../../src/repositories/vault/index.js';

const scope = { userId: 'u1', chatSessionId: 's1' };

function row(name: string, tag: MappingRow['tag'], value: string, display: string | null): MappingRow {
  return {
    table: 'placeholders', id: 1, user_id: 'u1', session_id: 's1', wallet_address: null,
    source: 'USER', placeholder_name: name, placeholder_value: value, tag, display_value: display,
  };
}

const rows = [
  row('<Placeholder_Contact_name1>', 'contact_name', 'shreya', 'Shreya'),
  row('<Placeholder_Public_address1>', 'public_address', '0xabc0000000000000000000000000000000000001', '0xAbC0000000000000000000000000000000000001'),
  row('<Placeholder_Contact_name2>', 'contact_name', 'old', null),
];

const vault: ReferenceVault = {
  findMappingsByName: (_scope, names) => rows.filter((r) => names.includes(r.placeholder_name)),
  listMappings: () => [],
};
const gate = createReferenceGate({ vault });

test('a contact-name placeholder in the token name becomes the exact words typed', async () => {
  const result = await gate.resolveArgs({ chainId: 1, spec: { name: '<Placeholder_Contact_name1> Coin', symbol: 'SHC' } }, scope, 'build_standard_contract');
  assert.deepEqual(result, { ok: true, args: { chainId: 1, spec: { name: 'Shreya Coin', symbol: 'SHC' } } });
});

test('the same applies to the experiment-B tools (their own field paths)', async () => {
  const custom = await gate.resolveArgs({ chainId: 1, name: '<Placeholder_Contact_name1> Escrow' }, scope, 'build_custom_contract');
  assert.equal(custom.ok && (custom.args as { name: string }).name, 'Shreya Escrow');
  const standard = await gate.resolveArgs({ chainId: 1, spec: { name: '<Placeholder_Contact_name1>' } }, scope, 'build_standard_contract');
  assert.equal(standard.ok && (standard.args as { spec: { name: string } }).spec.name, 'Shreya');
});

test('an address can never become a token name', async () => {
  const result = await gate.resolveArgs({ spec: { name: '<Placeholder_Public_address1> Coin' } }, scope, 'build_standard_contract');
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.code, 'LITERAL_FIELD_REJECTED');
});

test('an old mapping without the original words asks for the name again instead of guessing', async () => {
  const result = await gate.resolveArgs({ spec: { name: '<Placeholder_Contact_name2> Coin' } }, scope, 'build_standard_contract');
  assert.equal(!result.ok && result.code, 'LITERAL_VALUE_UNAVAILABLE');
});

test('outside literal fields, and for other tools, nothing changes', async () => {
  const noTool = await gate.resolveArgs({ spec: { name: 'Plain Coin' } }, scope);
  assert.deepEqual(noTool, { ok: true, args: { spec: { name: 'Plain Coin' } } });
  // Same placeholder in a non-literal field of another tool is not text: a contact name must go through resolve first.
  const other = await gate.resolveArgs({ to: '<Placeholder_Contact_name1>' }, scope, 'propose_transaction');
  assert.equal(!other.ok && other.code, 'CONTACT_NEEDS_RESOLUTION');
});

test('a name in a contract tool\'s description or quotes stays the user\'s words and is never sent to the phonebook', async () => {
  const result = await gate.resolveArgs(
    { chainId: 1, name: '<Placeholder_Contact_name1>', description: 'A DAO governance contract called <Placeholder_Contact_name1>' },
    scope, 'build_custom_contract');
  assert.deepEqual(result, { ok: true, args: { chainId: 1, name: 'Shreya', description: 'A DAO governance contract called Shreya' } });
  const old = await gate.resolveArgs({ chainId: 1, name: 'Plain', description: 'called <Placeholder_Contact_name2>' }, scope, 'build_custom_contract');
  assert.equal(!old.ok && old.code, 'LITERAL_VALUE_UNAVAILABLE');
});
