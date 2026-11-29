// The "Shreya Coin" fix: in a contract's name/symbol, a firewall placeholder becomes the user's original words.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createReferenceGate, type ReferenceVault, type Resolver } from '../../../src/chat/reference-gate.js';
import type { MappingRow } from '../../../src/repositories/vault/index.js';

const scope = { userId: 'u1', chatSessionId: 's1' };

function row(name: string, tag: MappingRow['tag'], value: string, display: string | null): MappingRow {
  return {
    table: tag === 'public_address' ? 'web3_placeholders' : 'personal_placeholders', id: 1, user_id: 'u1', session_id: 's1',
    prompt_id: 'p', source: 'USER', placeholder_name: name, placeholder_value: value, tag, created_at: 1, display_value: display,
  } as MappingRow;
}

const rows = [
  row('<Contact_name1>', 'contact_name' as MappingRow['tag'], 'shreya', 'Shreya'),
  row('<Public_address1>', 'public_address', '0xabc0000000000000000000000000000000000001', '0xAbC0000000000000000000000000000000000001'),
  row('<Contact_name2>', 'contact_name' as MappingRow['tag'], 'old', null),
];

const vault: ReferenceVault = {
  findMappingsByName: (_scope, names) => rows.filter((r) => names.includes(r.placeholder_name)),
  findResolutions: () => [],
  listMappings: () => [],
  listResolutions: () => [],
};
const resolver: Resolver = { call: async () => { throw new Error('literal fields must not go through identity resolution'); } };
const gate = createReferenceGate({ vault, resolver });

test('a contact-name placeholder in the token name becomes the exact words typed', async () => {
  const result = await gate.resolveArgs({ chainId: 1, spec: { name: '<Contact_name1> Coin', symbol: 'SHC' } }, scope, 'build_standard_contract');
  assert.deepEqual(result, { ok: true, args: { chainId: 1, spec: { name: 'Shreya Coin', symbol: 'SHC' } } });
});

test('the same applies to the experiment-B tools (their own field paths)', async () => {
  const custom = await gate.resolveArgs({ chainId: 1, name: '<Contact_name1> Escrow' }, scope, 'build_custom_contract');
  assert.equal(custom.ok && (custom.args as { name: string }).name, 'Shreya Escrow');
  const standard = await gate.resolveArgs({ chainId: 1, spec: { name: '<Contact_name1>' } }, scope, 'build_standard_contract');
  assert.equal(standard.ok && (standard.args as { spec: { name: string } }).spec.name, 'Shreya');
});

test('an address can never become a token name', async () => {
  const result = await gate.resolveArgs({ spec: { name: '<Public_address1> Coin' } }, scope, 'build_standard_contract');
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.code, 'LITERAL_FIELD_REJECTED');
});

test('an old mapping without the original words asks for the name again instead of guessing', async () => {
  const result = await gate.resolveArgs({ spec: { name: '<Contact_name2> Coin' } }, scope, 'build_standard_contract');
  assert.equal(!result.ok && result.code, 'LITERAL_VALUE_UNAVAILABLE');
});

test('outside literal fields, and for other tools, nothing changes', async () => {
  const noTool = await gate.resolveArgs({ spec: { name: 'Plain Coin' } }, scope);
  assert.deepEqual(noTool, { ok: true, args: { spec: { name: 'Plain Coin' } } });
  // Same placeholder in a non-literal field of another tool still goes through identity resolution (and fails here).
  const other = await gate.resolveArgs({ to: '<Contact_name1>' }, scope, 'propose_transaction').catch((e: Error) => e);
  assert.ok(other instanceof Error);
});
