// References in tool calls, on a real (temporary, encrypted) firewall vault:
// placeholder → resolve step → tool_resolutions → real value in; real value → placeholder out.
//
// Run on its own:  node --import tsx --test test/unit/chat/reference-gate.test.ts

import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import { createRehydrator } from '../../../src/chat/rehydrate.js';
import { createReferenceGate, formatCalcArg } from '../../../src/chat/reference-gate.js';
import { createVaultResolver } from '../../../src/chat/vault-resolver.js';
import { createVaultContainer } from '../../../src/container.js';
import { StaticKeyProvider, tempDir, testConfig, testLogger } from '../../helpers.js';

const ALICE = { userId: 'alice', chatSessionId: 'chat-a' };
const BOB = { userId: 'bob', chatSessionId: 'chat-b' };
const ADDR = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
const ENS_ADDR = '0x1111111111111111111111111111111111111111';

function setup(t: Parameters<typeof tempDir>[0]) {
  const config = testConfig({ VAULT_DB_PATH: path.join(tempDir(t), 'private', 'vault.db') });
  const container = createVaultContainer(config, testLogger(config), { keyProvider: new StaticKeyProvider() });
  t.after(() => container.close());
  const vault = container.vault;
  // What the firewall would have stored for Alice's prompt "send 5 to 0xd8dA… and alice.eth".
  vault.resolveMappings([
    { userId: 'alice', sessionId: 'chat-a', promptId: 'p1', source: 'USER', category: 'public_address', normalizedValue: ADDR },
    { userId: 'alice', sessionId: 'chat-a', promptId: 'p1', source: 'USER', category: 'ethereum_name', normalizedValue: 'alice.eth' },
    { userId: 'alice', sessionId: 'chat-a', promptId: 'p1', source: 'USER', category: 'number', normalizedValue: '5' },
    { userId: 'alice', sessionId: 'chat-a', promptId: 'p1', source: 'USER', category: 'contact_name', normalizedValue: 'mom' },
  ]);
  const ensCalls: string[] = [];
  const resolver = createVaultResolver(vault, async (name) => (ensCalls.push(name), name === 'alice.eth' ? ENS_ADDR : null));
  return { vault, gate: createReferenceGate({ vault, resolver }), ensCalls };
}

test('placeholders in tool args become real values; tool_resolutions gets one row each', async (t) => {
  const { vault, gate, ensCalls } = setup(t);
  const res = await gate.resolveArgs(
    { operation: 'account_read', address: '<Placeholder_Public_address1>', note: 'compare with <Placeholder_Eth_name1>', chain_id: 1 },
    ALICE,
  );
  assert.deepEqual(res, {
    ok: true,
    args: { operation: 'account_read', address: ADDR, note: `compare with ${ENS_ADDR.toLowerCase()}`, chain_id: 1 },
  });
  assert.deepEqual(ensCalls, ['alice.eth']);
  const rows = vault.listResolutions({ userId: 'alice', sessionId: 'chat-a', limit: 10 });
  assert.deepEqual(rows.map((r) => [r.source_placeholder, r.resolved_placeholder, r.resolver]), [
    ['<Placeholder_Public_address1>', '<Resolved1>', 'vault_direct'],
    ['<Placeholder_Eth_name1>', '<Resolved2>', 'ens'],
  ]);

  // Idempotent: resolving again reuses the rows; <ResolvedN> refs work too.
  const again = await gate.resolveArgs({ a: '<Placeholder_Public_address1>', b: '<Resolved2>' }, ALICE);
  assert.deepEqual(again, { ok: true, args: { a: ADDR, b: ENS_ADDR.toLowerCase() } });
  assert.equal(vault.listResolutions({ limit: 10 }).length, 2);
});

test("another user's placeholders and references don't resolve", async (t) => {
  const { gate } = setup(t);
  await gate.resolveArgs({ address: '<Placeholder_Public_address1>' }, ALICE); // creates <Resolved1> for Alice
  const viaPlaceholder = await gate.resolveArgs({ address: '<Placeholder_Public_address1>' }, BOB);
  assert.equal(viaPlaceholder.ok, false);
  const viaResolved = await gate.resolveArgs({ address: '<Resolved1>' }, BOB);
  assert.deepEqual(viaResolved, { ok: false, code: 'REFERENCE_NOT_FOUND', message: '<Resolved1> is not a known reference in this chat.' });
});

test('unresolvable values stop the tool call with an error for the model', async (t) => {
  const { gate } = setup(t);
  const contact = await gate.resolveArgs({ to: '<Placeholder_Contact_name1>' }, ALICE); // no address book yet
  assert.equal(contact.ok, false);
  assert.match(!contact.ok ? contact.message : '', /NO_TRUSTED_RESOLUTION/);
  const unknown = await gate.resolveArgs({ to: '<Placeholder_Public_address9>' }, ALICE);
  assert.match(!unknown.ok ? unknown.message : '', /PLACEHOLDER_NOT_FOUND/);
});

test('args without placeholders pass through untouched', async (t) => {
  const { gate } = setup(t);
  const args = { address: ADDR, list: [1, 'x'], nested: { a: '<not a placeholder>' } };
  assert.deepEqual(await gate.resolveArgs(args, ALICE), { ok: true, args });
});

test('tool output is masked: real values back to the placeholders the model knows', async (t) => {
  const { gate } = setup(t);
  await gate.resolveArgs({ a: '<Placeholder_Eth_name1>' }, ALICE);
  const output = JSON.stringify({ address: ADDR.toLowerCase(), owner: ENS_ADDR, balance: '5000000000000000000', n: 5 });
  const masked = await gate.maskOutput(output, ALICE);
  assert.equal(masked, JSON.stringify({ address: '<Placeholder_Public_address1>', owner: '<Placeholder_Eth_name1>', balance: '5000000000000000000', n: 5 }));
  // Bob's chat knows none of these values.
  assert.equal(await gate.maskOutput(output, BOB), output);
});

test('rehydrate (owner only) restores placeholders and resolved refs', async (t) => {
  const { vault, gate } = setup(t);
  await gate.resolveArgs({ a: '<Placeholder_Eth_name1>' }, ALICE);
  const forAlice = createRehydrator(vault, ALICE);
  assert.equal(forAlice('send <Placeholder_Number1> ETH to <Placeholder_Eth_name1> (<Resolved1>), not <Placeholder_Public_address7>'),
    `send 5 ETH to alice.eth (${ENS_ADDR.toLowerCase()}), not <Placeholder_Public_address7>`);
  assert.equal(createRehydrator(vault, BOB)('to <Placeholder_Eth_name1>'), 'to <Placeholder_Eth_name1>');
});

// ─── reference_calculator results as tool arguments ──────────────────────────

test('formatCalcArg: plain decimals, float noise removed, integers exact, never an exponent', () => {
  const cases: Array<[number, string | null]> = [
    [0.1 + 0.2, '0.3'],
    [1.005 * 1000, '1005'],
    [150, '150'],
    [-1000, '-1000'],
    [1234567.5, '1234567.5'],
    [-0, '0'],
    [2 ** 53, '9007199254740992'], // integers are never rounded
    [2 ** 53 + 2, '9007199254740994'],
    [1e21, '1000000000000000000000'], // String() would give "1e+21"
    [1e-7, '0.0000001'], // String() would give "1e-7"
    [0.000001234, '0.000001234'],
    [Infinity, null],
    [-Infinity, null],
    [NaN, null],
  ];
  for (const [value, expected] of cases) assert.equal(formatCalcArg(value), expected, `formatCalcArg(${value})`);
});

test('a calculator result in tool args is replaced by its plain-decimal value', async (t) => {
  const { vault } = setup(t);
  const results: Record<string, number> = { '<Placeholder_Number7>': 0.1 + 0.2, '<Placeholder_Number8>': 1e21 };
  const gate = createReferenceGate({
    vault,
    resolver: createVaultResolver(vault, null),
    calcResults: { find: (scope, name) => (scope.userId === 'alice' ? results[name] : undefined) },
  });
  const res = await gate.resolveArgs({ amount: '<Placeholder_Number7>', wei: '<Placeholder_Number8>', fee: '<Placeholder_Number1>' }, ALICE);
  // <Placeholder_Number1> is the firewall's "5": calculator results and vault values side by side.
  assert.deepEqual(res, { ok: true, args: { amount: '0.3', wei: '1000000000000000000000', fee: '5' } });
});

test('a calculator result that is not a finite number stops the tool call', async (t) => {
  const { vault } = setup(t);
  const gate = createReferenceGate({
    vault,
    resolver: createVaultResolver(vault, null),
    calcResults: { find: () => Infinity },
  });
  const res = await gate.resolveArgs({ amount: '<Placeholder_Number7>' }, ALICE);
  assert.equal(res.ok, false);
  assert.equal((res as { code: string }).code, 'REFERENCE_DATA_INVALID');
});
