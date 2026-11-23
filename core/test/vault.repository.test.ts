import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3-multiple-ciphers';
import { createVaultContainer } from '../src/container.js';
import { VaultError, type MappingIdentity } from '../src/repositories/vault/index.js';
import { StaticKeyProvider, tempDir, testConfig, testLogger } from './helpers.js';

function setup(t: Parameters<typeof tempDir>[0]) {
  const dbPath = path.join(tempDir(t), 'private', 'vault.db');
  const config = testConfig({ VAULT_DB_PATH: dbPath });
  const keys = new StaticKeyProvider();
  const container = createVaultContainer(config, testLogger(config), { keyProvider: keys });
  t.after(() => container.close());
  return { dbPath, config, keys, container, vault: container.vault };
}

const id = (category: MappingIdentity['category'], normalizedValue: string, over: Partial<MappingIdentity> = {}): MappingIdentity => ({
  userId: 'user-a',
  sessionId: 'session-a',
  promptId: 'prompt-a',
  source: 'USER',
  category,
  normalizedValue,
  ...over,
});

test('creates the v5 schema, encrypted, with restrictive permissions', (t) => {
  const { dbPath, container, keys } = setup(t);
  const diag = container.connector.diagnostics();
  assert.equal(diag.cipher, 'sqlcipher');
  assert.equal(diag.schemaVersion, 5);
  assert.deepEqual(diag.tables, ['personal_placeholders', 'session_placeholder_counters', 'tool_resolutions', 'web3_placeholders']);
  assert.equal(diag.databaseMode, '0o600');
  assert.equal(diag.directoryMode, '0o700');
  assert.deepEqual(keys.calls, [{ allowCreate: true }]);

  // Without the key the file is unreadable (not a plain SQLite database).
  const plain = new Database(dbPath, { readonly: true });
  assert.throws(() => plain.prepare('SELECT name FROM sqlite_master').all(), /file is not a database/);
  plain.close();
  assert.notEqual(fs.readFileSync(dbPath).subarray(0, 15).toString(), 'SQLite format 3');
});

test('allocates per-category indexes and isolates values across prompts', (t) => {
  const { vault } = setup(t);
  const first = vault.resolveMappings([
    id('number', '5'),
    id('ethereum_name', 'alice.eth'),
    id('number', '10'),
    id('ethereum_name', 'bob.eth'),
  ]);
  assert.deepEqual(first.map((m) => m.placeholderName), ['<Placeholder_Number1>', '<Placeholder_Eth_name1>', '<Placeholder_Number2>', '<Placeholder_Eth_name2>']);
  assert.ok(first.every((m) => !m.reused));

  // Next prompt in the same session: does NOT reuse alice.eth; allocates new reference from counter.
  const second = vault.resolveMappings([
    id('ethereum_name', 'alice.eth', { promptId: 'prompt-b' }),
    id('ethereum_name', 'carol.eth', { promptId: 'prompt-b' }),
  ]);
  assert.deepEqual(second.map((m) => [m.placeholderName, m.reused]), [['<Placeholder_Eth_name3>', false], ['<Placeholder_Eth_name4>', false]]);

  // New session starts at 1 again.
  const other = vault.resolveMappings([id('ethereum_name', 'carol.eth', { sessionId: 'session-b' })]);
  assert.equal(other[0]?.placeholderName, '<Placeholder_Eth_name1>');

  const rows = vault.listMappings({ sessionId: 'session-a', limit: 100 });
  assert.equal(rows.length, 6);
  assert.deepEqual(
    rows.filter((r) => r.table === 'web3_placeholders').map((r) => [r.placeholder_name, r.placeholder_value, r.prompt_id]),
    [
      ['<Placeholder_Eth_name1>', 'alice.eth', 'prompt-a'],
      ['<Placeholder_Eth_name2>', 'bob.eth', 'prompt-a'],
      ['<Placeholder_Eth_name3>', 'alice.eth', 'prompt-b'],
      ['<Placeholder_Eth_name4>', 'carol.eth', 'prompt-b'],
    ],
  );
  assert.deepEqual(vault.countRows(), {
    web3_placeholders: 5,
    personal_placeholders: 2,
    session_placeholder_counters: 3,
    tool_resolutions: 0,
  });

  const counter = vault.queryReadOnly(
    'SELECT next_index FROM session_placeholder_counters WHERE user_id=? AND session_id=? AND source=? AND tag=?',
    ['user-a', 'session-a', 'USER', 'ethereum_name'],
  );
  assert.deepEqual(counter, [{ next_index: 5 }]);
});

test('same prompt retry reuses its mapping', (t) => {
  const { vault } = setup(t);
  const first = vault.resolveMappings([id('contact_name', 'Aryan', { promptId: 'p1' })]);
  const retry = vault.resolveMappings([id('contact_name', 'Aryan', { promptId: 'p1' })]);
  assert.equal(first[0]?.placeholderName, '<Placeholder_Contact_name1>');
  assert.equal(first[0]?.reused, false);
  assert.equal(retry[0]?.placeholderName, '<Placeholder_Contact_name1>');
  assert.equal(retry[0]?.reused, true);
});

test('v4 schema is rejected instead of migrated', (t) => {
  const { config, container } = setup(t);
  container.connector.db.pragma('user_version=4');
  container.close();
  assert.throws(
    () => createVaultContainer(config, testLogger(config), { keyProvider: new StaticKeyProvider() }),
    (e: unknown) => e instanceof VaultError && e.code === 'VAULT_SCHEMA_UNSUPPORTED',
  );
});

test('rejects duplicate identities and mixed scopes without writing', (t) => {
  const { vault } = setup(t);
  assert.throws(() => vault.resolveMappings([id('number', '1'), id('number', '1')]), (e: unknown) => e instanceof VaultError && e.code === 'DUPLICATE_MAPPING_IDENTITY');
  assert.throws(
    () => vault.resolveMappings([id('number', '1'), id('number', '2', { promptId: 'other' })]),
    (e: unknown) => e instanceof VaultError && e.code === 'MAPPING_SCOPE_MISMATCH',
  );
  assert.equal(vault.countRows().personal_placeholders, 0);
});

test('reopens an existing vault without creating a new key', (t) => {
  const { config, keys, container } = setup(t);
  container.vault.resolveMappings([id('email_id', 'a@example.com')]);
  container.close();

  const reopened = createVaultContainer(config, testLogger(config), { keyProvider: keys });
  t.after(() => reopened.close());
  assert.deepEqual(keys.calls.at(-1), { allowCreate: false });
  assert.equal(reopened.vault.listMappings({ limit: 10 })[0]?.placeholder_name, '<Placeholder_Email_id1>');
});

test('wrong key is rejected', (t) => {
  const { config, container } = setup(t);
  container.close();
  assert.throws(
    () => createVaultContainer(config, testLogger(config), { keyProvider: new StaticKeyProvider('cd'.repeat(32)) }),
    /VAULT_WRONG_KEY_OR_NOT_ENCRYPTED/,
  );
});

test('read-only container serves queries and refuses writes', (t) => {
  const { config, keys, container } = setup(t);
  container.vault.resolveMappings([id('phone_number', '+911234567890')]);
  container.close();

  const ro = createVaultContainer(config, testLogger(config), { keyProvider: keys, readonly: true });
  t.after(() => ro.close());
  assert.deepEqual(ro.vault.queryReadOnly('SELECT tag, count(*) AS n FROM personal_placeholders GROUP BY tag'), [
    { tag: 'phone_number', n: 1 },
  ]);
  assert.throws(() => ro.vault.queryReadOnly('DELETE FROM personal_placeholders'), /VAULT_QUERY_NOT_READONLY/);
});
