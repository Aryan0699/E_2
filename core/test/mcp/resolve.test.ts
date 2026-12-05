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
  source: 'USER', placeholder_name: '<Placeholder_Contact_name1>', placeholder_value: 'Victor', tag: 'contact_name',
};

function setup(blocked = false) {
  const writes: string[] = [];
  configureResolveMcpRuntime({
    getIdentity: () => ({ userId: 'u1', sessionId: 's1', walletAddress: wallet }),
    getContact: (userId, name) => userId === 'u1' && ['Victor', 'Wendy'].includes(name) ? { address: recipient } : undefined,
    isBlocked: () => blocked,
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

test('blocked contact does not produce a usable address placeholder', async () => {
  const writes = setup(true);
  assert.deepEqual(await resolveMcp({ name: '<Placeholder_Contact_name1>' }), {
    status: 'BLOCKED', message: 'This destination is blocked in your Phonebook. No address was queued.',
  });
  assert.equal(writes.length, 0);
});

test('blocked ENS destination does not produce a usable address placeholder', async () => {
  let writes = 0;
  configureResolveMcpRuntime({
    getIdentity: () => ({ userId: 'u1', sessionId: 's1', walletAddress: wallet }),
    getContact: () => undefined,
    isBlocked: (_userId, address) => address.toLowerCase() === recipient.toLowerCase(),
    getVault: () => ({ findMappingsByName: () => [], addPhonebookAddress: () => { writes++; return '<Placeholder_Public_address1>'; } }),
    resolveEns: async () => ({ address: recipient, isChainSpecific: false }),
  });
  assert.deepEqual(await resolveMcp({ name: 'grace.eth' }), {
    status: 'BLOCKED', message: 'This destination is blocked in your Phonebook. No address was queued.',
  });
  assert.equal(writes, 0);
});

test('plain names need user input while contact placeholders resolve', async () => {
  const writes = setup();
  assert.deepEqual(await resolveMcp({ name: 'Wendy' }), {
    status: 'NEEDS_INPUT', message: 'Ask user for ENS name or wallet address',
  });
  assert.deepEqual(await resolveMcp({ name: '<Placeholder_Contact_name1>' }), {
    status: 'SUCCESS', placeholder: '<Placeholder_Public_address1>',
    message: 'This is the resolved public address for <Placeholder_Contact_name1>. Use <Placeholder_Public_address1> instead of <Placeholder_Contact_name1>.',
  });
  assert.equal(writes.length, 1);
});

test('missing names and other placeholder categories never write', async () => {
  const writes = setup();
  assert.deepEqual(await resolveMcp({ name: 'Nobody' }), {
    status: 'NEEDS_INPUT', message: 'Ask user for ENS name or wallet address',
  });
  assert.deepEqual(await resolveMcp({ name: '<PlaceholderName1>' }), {
    status: 'NEEDS_INPUT', message: 'Ask user for ENS name or wallet address',
  });
  assert.deepEqual(await resolveMcp({ name: '<Placeholder_PersonName1>' }), {
    status: 'NEEDS_INPUT', message: 'Ask user for ENS name or wallet address',
  });
  assert.deepEqual(await resolveMcp({ name: '<Placeholder_Number1>' }), {
    status: 'UNSUPPORTED_INPUT', message: 'This tool resolves contact and ENS placeholders or ENS names.',
  });
  assert.equal(writes.length, 0);
});

test('model cannot provide trusted identity fields', async () => {
  setup();
  const tool = tools.find((candidate) => candidate.name === 'resolve')!;
  const result = await tool.run({ name: 'Victor', userId: 'other-user' });
  assert.equal(result.isError, true);
});

test('real encrypted app phonebook and vault share the resolved address flow', async (t) => {
  const dir = tempDir(t);
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db'), VAULT_DB_PATH: path.join(dir, 'vault.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
  t.after(closeDatabase);
  const container = createVaultContainer(config, testLogger(config), { keyProvider: new StaticKeyProvider() });
  t.after(() => container.close());
  addContact('u1', { name: 'Victor', address: recipient });
  container.vault.resolveMappings([{
    userId: 'u1', sessionId: 's1', promptId: 'p1', source: 'USER', category: 'contact_name',
    walletAddress: wallet, normalizedValue: 'Victor',
  }]);
  configureResolveMcpRuntime({
    getIdentity: () => ({ userId: 'u1', sessionId: 's1', walletAddress: wallet }),
    getContact: productionContactLookup,
    getVault: () => container.vault,
  });
  assert.deepEqual(await resolveMcp({ name: '<Placeholder_ContactName1>' }),
    { status: 'SUCCESS', placeholder: '<Placeholder_Public_address1>',
      message: 'This is the resolved public address for <Placeholder_ContactName1>. Use <Placeholder_Public_address1> instead of <Placeholder_ContactName1>.' });
  assert.deepEqual(await resolveMcp({ name: 'victor' }),
    { status: 'NEEDS_INPUT', message: 'Ask user for ENS name or wallet address' });
  assert.deepEqual(container.vault.queryReadOnly(
    'SELECT user_id, session_id, wallet_address, placeholder, value FROM placeholders WHERE placeholder=?',
    ['<Placeholder_Public_address1>'],
  ), [{ user_id: 'u1', session_id: 's1', wallet_address: wallet, placeholder: '<Placeholder_Public_address1>', value: recipient }]);
  assert.equal(container.vault.countRows().placeholders, 2);
});

test('ENS: resolves valid .eth domain using resolveEns', async () => {
  const writes: string[] = [];
  const ensAddress = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045';
  configureResolveMcpRuntime({
    getIdentity: () => ({ userId: 'u1', sessionId: 's1', walletAddress: wallet }),
    getContact: () => undefined,
    getVault: () => ({
      findMappingsByName: () => [],
      addPhonebookAddress: (scope, connectedWallet, address) => {
        writes.push(address);
        return `<Placeholder_Public_address${writes.length}>`;
      },
    }),
    resolveEns: async (name) => {
      assert.equal(name, 'vitalik.eth');
      return { address: ensAddress, isChainSpecific: false };
    },
  });

  const res = await resolveMcp({ name: 'vitalik.eth' });
  assert.deepEqual(res, {
    status: 'SUCCESS',
    placeholder: '<Placeholder_Public_address1>',
    message: 'This is the resolved public address for vitalik.eth. Use <Placeholder_Public_address1> instead of vitalik.eth.',
  });
  assert.equal(writes.length, 1);
});

test('ENS: unmasks <Placeholder_Eth_nameN> and resolves', async () => {
  const writes: string[] = [];
  const ethSaved: MappingRow = {
    table: 'placeholders', id: 2, user_id: 'u1', session_id: 's1', wallet_address: wallet,
    source: 'USER', placeholder_name: '<Placeholder_Eth_name1>', placeholder_value: 'alice.eth', tag: 'ethereum_name',
  };
  configureResolveMcpRuntime({
    getIdentity: () => ({ userId: 'u1', sessionId: 's1', walletAddress: wallet }),
    getContact: () => undefined,
    getVault: () => ({
      findMappingsByName: (scope, names) => names.includes(ethSaved.placeholder_name) ? [ethSaved] : [],
      addPhonebookAddress: (scope, connectedWallet, address) => {
        writes.push(address);
        return `<Placeholder_Public_address${writes.length}>`;
      },
    }),
    resolveEns: async (name) => {
      assert.equal(name, 'alice.eth');
      return { address: recipient, isChainSpecific: false };
    },
  });

  const res = await resolveMcp({ name: '<Placeholder_Eth_name1>' });
  assert.deepEqual(res, {
    status: 'SUCCESS',
    placeholder: '<Placeholder_Public_address1>',
    message: 'This is the resolved public address for <Placeholder_Eth_name1>. Use <Placeholder_Public_address1> instead of <Placeholder_Eth_name1>.',
  });
});

test('ENS: handles destination chain-specific vs L1 fallback notices', async () => {
  let queriedChainId: number | undefined;
  configureResolveMcpRuntime({
    getIdentity: () => ({ userId: 'u1', sessionId: 's1', walletAddress: wallet }),
    getContact: () => undefined,
    getVault: () => ({
      findMappingsByName: () => [],
      addPhonebookAddress: () => '<Placeholder_Public_address1>',
    }),
    resolveEns: async (name, opts) => {
      queriedChainId = opts?.targetChainId;
      return { address: recipient, isChainSpecific: false }; // fallback
    },
  });

  const res = await resolveMcp({ name: 'bob.eth', chainId: 42161 });
  assert.equal(queriedChainId, 42161);
  assert.equal(res.status, 'SUCCESS');
  assert.ok(res.message?.includes('using Ethereum L1 address as fallback for chain 42161'));
});

test('ENS: strict namespace prevents contact alias matching on domain input', async () => {
  let ensCalled = false;
  configureResolveMcpRuntime({
    getIdentity: () => ({ userId: 'u1', sessionId: 's1', walletAddress: wallet }),
    getContact: () => ({ address: '0x3333333333333333333333333333333333333333' }), // contact named vitalik.eth
    getVault: () => ({
      findMappingsByName: () => [],
      addPhonebookAddress: () => '<Placeholder_Public_address1>',
    }),
    resolveEns: async () => {
      ensCalled = true;
      return { address: recipient, isChainSpecific: false };
    },
  });

  const res = await resolveMcp({ name: 'vitalik.eth' });
  assert.equal(ensCalled, true);
  assert.equal(res.status, 'SUCCESS');
});

test('ENS: surfaces NOT_FOUND, INVALID_NAME, and RPC_ERROR cleanly', async () => {
  configureResolveMcpRuntime({
    getIdentity: () => ({ userId: 'u1', sessionId: 's1', walletAddress: wallet }),
    getContact: () => undefined,
    getVault: () => ({ findMappingsByName: () => [], addPhonebookAddress: () => '' }),
    resolveEns: async (name) => {
      if (name === 'notfound.eth') return { address: null, isChainSpecific: false };
      if (name === 'invalid.eth') return { address: null, isChainSpecific: false, error: 'INVALID_NAME' };
      return { address: null, isChainSpecific: false, error: 'RPC_ERROR' };
    },
  });

  const nf = await resolveMcp({ name: 'notfound.eth' });
  assert.equal(nf.status, 'NOT_FOUND');

  const inv = await resolveMcp({ name: 'invalid.eth' });
  assert.equal(inv.status, 'INVALID_NAME');

  const rpc = await resolveMcp({ name: 'error.eth' });
  assert.equal(rpc.status, 'RPC_ERROR');
});
