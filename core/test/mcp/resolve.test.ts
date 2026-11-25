import assert from 'node:assert/strict';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { createVaultContainer } from '../../src/container.js';
import { closeDatabase, initDatabase } from '../../src/db/index.js';
import { tools } from '../../src/mcp/registry.js';
import { configureResolveMcpRuntime, productionContactLookup, resetResolveMcpRuntimeForTests, resolveMcp } from '../../src/mcp/mcp_tools/resolve.js';
import { addContact } from '../../src/phonebook/database.js';
import type { MappingRow } from '../../src/repositories/vault/index.js';
import { StaticKeyProvider, tempDir, testConfig, testLogger } from '../helpers.js';

afterEach(resetResolveMcpRuntimeForTests);
const wallet = '0x1111111111111111111111111111111111111111';
const recipient = '0x2222222222222222222222222222222222222222';
const saved: MappingRow = {
  table: 'placeholders', id: 1, user_id: 'u1', session_id: 's1', wallet_address: wallet,
  source: 'USER', placeholder_name: '<Placeholder_Contact_name1>', placeholder_value: 'Aryan', tag: 'contact_name',
};

function setup() {
  const writes: string[] = [];
  configureResolveMcpRuntime({
    getIdentity: () => ({ userId: 'u1', sessionId: 's1', walletAddress: wallet }),
    getContact: (userId, name) => userId === 'u1' && ['Aryan', 'Riddhi'].includes(name) ? { address: recipient } : undefined,
    getVault: () => ({
      findMappingsByName: (scope, names) => scope.userId === 'u1' && scope.sessionId === 's1' && names.includes(saved.placeholder_name) ? [saved] : [],
      addPhonebookAddress: (scope, connectedWallet, address) => {
        assert.equal(scope.userId, 'u1');
        assert.equal(connectedWallet, wallet);
        assert.equal(address, recipient);
        writes.push(address);
        return `<Placeholder_Public_address${writes.length}>`;
      },
    }),
  });
  return writes;
}

test('registry exposes the phonebook resolve tool', () => {
  assert.ok(tools.some((tool) => tool.name === 'resolve'));
});

test('plain and contact-placeholder names get a public-address placeholder', async () => {
  const writes = setup();
  assert.deepEqual(await resolveMcp({ name: 'Riddhi' }), {
    status: 'SUCCESS', placeholder: '<Placeholder_Public_address1>',
    message: 'This is the resolved public address for Riddhi. Use <Placeholder_Public_address1> instead of Riddhi.',
  });
  assert.deepEqual(await resolveMcp({ name: '<Placeholder_Contact_name1>' }), {
    status: 'SUCCESS', placeholder: '<Placeholder_Public_address2>',
    message: 'This is the resolved public address for <Placeholder_Contact_name1>. Use <Placeholder_Public_address2> instead of <Placeholder_Contact_name1>.',
  });
  assert.equal(writes.length, 2);
});

test('missing names and other placeholder categories never write', async () => {
  const writes = setup();
  assert.deepEqual(await resolveMcp({ name: 'Nobody' }), {
    status: 'NOT_FOUND', message: 'No such name found in phonebook, ask user explicitly the wallet address or ens name',
  });
  assert.deepEqual(await resolveMcp({ name: '<Placeholder_Number1>' }), {
    status: 'UNSUPPORTED_INPUT', message: 'This tool only resolves a user name to its address if it exists in the phonebook.',
  });
  assert.equal(writes.length, 0);
});

test('model cannot provide trusted identity fields', async () => {
  setup();
  const tool = tools.find((candidate) => candidate.name === 'resolve')!;
  const result = await tool.run({ name: 'Aryan', userId: 'other-user' });
  assert.equal(result.isError, true);
});

test('real encrypted app phonebook and vault share the resolved address flow', async (t) => {
  const dir = tempDir(t);
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db'), VAULT_DB_PATH: path.join(dir, 'vault.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
  t.after(closeDatabase);
  const container = createVaultContainer(config, testLogger(config), { keyProvider: new StaticKeyProvider() });
  t.after(() => container.close());
  addContact('u1', { name: 'Aryan', address: recipient });
  container.vault.resolveMappings([{
    userId: 'u1', sessionId: 's1', promptId: 'p1', source: 'USER', category: 'contact_name',
    walletAddress: wallet, normalizedValue: 'Aryan',
  }]);
  configureResolveMcpRuntime({
    getIdentity: () => ({ userId: 'u1', sessionId: 's1', walletAddress: wallet }),
    getContact: productionContactLookup,
    getVault: () => container.vault,
  });
  assert.deepEqual(await resolveMcp({ name: '<Placeholder_Contact_name1>' }),
    { status: 'SUCCESS', placeholder: '<Placeholder_Public_address1>',
      message: 'This is the resolved public address for <Placeholder_Contact_name1>. Use <Placeholder_Public_address1> instead of <Placeholder_Contact_name1>.' });
  assert.deepEqual(await resolveMcp({ name: 'aryan' }),
    { status: 'SUCCESS', placeholder: '<Placeholder_Public_address2>',
      message: 'This is the resolved public address for aryan. Use <Placeholder_Public_address2> instead of aryan.' });
  assert.deepEqual(container.vault.queryReadOnly(
    'SELECT user_id, session_id, wallet_address, placeholder, value FROM placeholders WHERE placeholder=?',
    ['<Placeholder_Public_address1>'],
  ), [{ user_id: 'u1', session_id: 's1', wallet_address: wallet, placeholder: '<Placeholder_Public_address1>', value: recipient }]);
  assert.equal(container.vault.countRows().placeholders, 3);
});
