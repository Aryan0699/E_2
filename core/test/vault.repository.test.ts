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

test('creates the v11 seven-column schema, encrypted, with restrictive permissions', (t) => {
  const { dbPath, container, keys } = setup(t);
  const diag = container.connector.diagnostics();
  assert.equal(diag.cipher, 'sqlcipher');
  assert.equal(diag.schemaVersion, 11);
  assert.deepEqual(diag.tables, ['placeholders', 'session_placeholder_counters']);
  assert.deepEqual((container.connector.db.pragma('table_info(placeholders)') as Array<{name: string}>).map((r) => r.name),
    ['user_id', 'session_id', 'wallet_address', 'source', 'placeholder', 'value', 'display_value']);
  // POSIX permission modes do not exist on Windows (always reported as 0o666); checked everywhere else.
  if (process.platform !== 'win32') {
    assert.equal(diag.databaseMode, '0o600');
    assert.equal(diag.directoryMode, '0o700');
  }
  assert.deepEqual(keys.calls, [{ allowCreate: true }]);

  // Without the key the file is unreadable (not a plain SQLite database).
  const plain = new Database(dbPath, { readonly: true });
  assert.throws(() => plain.prepare('SELECT name FROM sqlite_master').all(), /file is not a database/);
  plain.close();
  assert.notEqual(fs.readFileSync(dbPath).subarray(0, 15).toString(), 'SQLite format 3');
});

test('chat cleanup removes only its mappings and counters and can be retried', (t) => {
  const { vault } = setup(t);
  vault.resolveMappings([id('number', '5')]);
  vault.resolveMappings([id('number', '10', { sessionId: 'session-b' })]);
  vault.resolveMappings([id('number', '15', { userId: 'user-b' })]);
  vault.deleteChatMappings('user-a', 'session-a');
  vault.deleteChatMappings('user-a', 'session-a');
  assert.deepEqual(vault.listMappings({ limit: 10 }).map((row) => row.placeholder_value), ['10', '15']);
  assert.deepEqual(vault.countRows(), { placeholders: 2, session_placeholder_counters: 2 });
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
    rows.filter((r) => r.tag === 'ethereum_name').map((r) => [r.placeholder_name, r.placeholder_value]),
    [
      ['<Placeholder_Eth_name1>', 'alice.eth'],
      ['<Placeholder_Eth_name2>', 'bob.eth'],
      ['<Placeholder_Eth_name3>', 'alice.eth'],
      ['<Placeholder_Eth_name4>', 'carol.eth'],
    ],
  );
  assert.deepEqual(vault.countRows(), {
    placeholders: 7,
    session_placeholder_counters: 3,
  });

  const counter = vault.queryReadOnly(
    'SELECT next_index FROM session_placeholder_counters WHERE user_id=? AND session_id=? AND tag=?',
    ['user-a', 'session-a', 'ethereum_name'],
  );
  assert.deepEqual(counter, [{ next_index: 5 }]);
});

test('same prompt retry allocates a new mapping without prompt metadata', (t) => {
  const { vault } = setup(t);
  const first = vault.resolveMappings([id('contact_name', 'Aryan', { promptId: 'p1' })]);
  const retry = vault.resolveMappings([id('contact_name', 'Aryan', { promptId: 'p1' })]);
  assert.equal(first[0]?.placeholderName, '<Placeholder_ContactName1>');
  assert.equal(first[0]?.reused, false);
  assert.equal(retry[0]?.placeholderName, '<Placeholder_ContactName2>');
  assert.equal(retry[0]?.reused, false);
});

test('verified contacts and detected names have independent session counters', (t) => {
  const { vault } = setup(t);
  const first = vault.resolveMappings([
    id('contact_name', 'adarsh', { promptId: 'p1' }),
    id('person_name', 'adarsh3', { promptId: 'p1' }),
  ]);
  assert.deepEqual(first.map((row) => row.placeholderName), ['<Placeholder_ContactName1>', '<Placeholder_PersonName1>']);
  const second = vault.resolveMappings([
    id('contact_name', 'adarsh2', { promptId: 'p2' }),
    id('person_name', 'other', { promptId: 'p2' }),
  ]);
  assert.deepEqual(second.map((row) => row.placeholderName), ['<Placeholder_ContactName2>', '<Placeholder_PersonName2>']);
  assert.deepEqual(vault.queryReadOnly(
    'SELECT tag, next_index FROM session_placeholder_counters WHERE user_id=? AND session_id=? ORDER BY tag',
    ['user-a', 'session-a'],
  ), [{ tag: 'contact_name', next_index: 3 }, { tag: 'person_name', next_index: 3 }]);
});

test('unclassified values use a separate session counter', (t) => {
  const { vault } = setup(t);
  assert.equal(vault.resolveMappings([id('unclassified_value', '0xAbc')])[0]?.placeholderName,
    '<Placeholder_Unclassified_Value1>');
  assert.equal(vault.resolveMappings([id('public_address', '0x1111111111111111111111111111111111111111')])[0]?.placeholderName,
    '<Placeholder_Public_address1>');
});

test('v8 counter table migrates to v9 while retaining existing contact indexes', (t) => {
  const { container, config, keys, vault } = setup(t);
  vault.resolveMappings([id('contact_name', 'adarsh')]);
  const db = container.connector.db;
  db.exec(`CREATE TABLE session_placeholder_counters_v8 (
    user_id TEXT NOT NULL COLLATE BINARY, session_id TEXT NOT NULL COLLATE BINARY,
    tag TEXT NOT NULL CHECK(tag IN ('contact_name','email_id','ethereum_name','number','phone_number','public_address','transaction_hash')),
    next_index INTEGER NOT NULL CHECK(next_index > 0), PRIMARY KEY(user_id, session_id, tag)
  ); INSERT INTO session_placeholder_counters_v8 SELECT * FROM session_placeholder_counters;
  DROP TABLE session_placeholder_counters;
  ALTER TABLE session_placeholder_counters_v8 RENAME TO session_placeholder_counters`);
  db.pragma('user_version=8');
  container.close();
  const reopened = createVaultContainer(config, testLogger(config), { keyProvider: keys });
  t.after(() => reopened.close());
  assert.equal(reopened.connector.diagnostics().schemaVersion, 11);
  assert.equal(reopened.vault.resolveMappings([id('contact_name', 'adarsh2', { promptId: 'p2' })])[0]?.placeholderName,
    '<Placeholder_ContactName2>');
  assert.equal(reopened.vault.resolveMappings([id('person_name', 'adarsh3', { promptId: 'p2' })])[0]?.placeholderName,
    '<Placeholder_PersonName1>');
});

test('stores the authenticated wallet address in the unified mapping table', (t) => {
  const { vault } = setup(t);
  vault.resolveMappings([id('number', '10.0', { walletAddress: '0xABCDEFabcdefABCDEFabcdefABCDEFabcdefABCD' })]);
  assert.deepEqual(vault.queryReadOnly(
    'SELECT user_id, session_id, wallet_address, placeholder, value FROM placeholders',
  ), [{
    user_id: 'user-a', session_id: 'session-a',
    wallet_address: '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd',
    placeholder: '<Placeholder_Number1>', value: '10.0',
  }]);
});

test('USER and EXTERNAL mappings remain distinguishable in the five-column table', (t) => {
  const { vault } = setup(t);
  const user = vault.resolveMappings([id('number', '5', { walletAddress: '0x1111111111111111111111111111111111111111' })])[0]!;
  const external = vault.resolveMappings([id('number', '7', { source: 'EXTERNAL', promptId: 'external-prompt' })])[0]!;
  assert.equal(user.placeholderName, '<Placeholder_Number1>');
  assert.equal(external.placeholderName, '<Placeholder_Number2>');
  assert.deepEqual(vault.queryReadOnly('SELECT wallet_address FROM placeholders ORDER BY placeholder'), [
    { wallet_address: '0x1111111111111111111111111111111111111111' },
    { wallet_address: null },
  ]);
  assert.equal(vault.findMappingsByName(SCOPE_A, [user.placeholderName, external.placeholderName]).length, 1);
  assert.equal(vault.findMappingsByName({ ...SCOPE_A, source: 'EXTERNAL' }, [user.placeholderName, external.placeholderName]).length, 1);
});

test('migrates unambiguous v5 mappings without dropping values', (t) => {
  const { config, container } = setup(t);
  const db = container.connector.db;
  db.exec(`DROP TABLE placeholders; DROP TABLE session_placeholder_counters;
    CREATE TABLE web3_placeholders (id INTEGER PRIMARY KEY, user_id TEXT, session_id TEXT,
      prompt_id TEXT, source TEXT, placeholder_name TEXT, placeholder_value TEXT, tag TEXT, created_at REAL);
    CREATE TABLE personal_placeholders (id INTEGER PRIMARY KEY, user_id TEXT, session_id TEXT,
      prompt_id TEXT, source TEXT, placeholder_name TEXT, placeholder_value TEXT, tag TEXT, created_at REAL);
    CREATE TABLE session_placeholder_counters (user_id TEXT, session_id TEXT, source TEXT,
      tag TEXT, next_index INTEGER);
    CREATE TABLE tool_resolutions (id INTEGER PRIMARY KEY, user_id TEXT, session_id TEXT,
      source TEXT, source_placeholder TEXT, resolved_placeholder TEXT, resolved_value TEXT,
      tag TEXT, resolver TEXT, created_at REAL);
    INSERT INTO personal_placeholders VALUES (1,'u','s','p','USER','<Placeholder_Number1>','10.0','number',1);
    INSERT INTO session_placeholder_counters VALUES ('u','s','USER','number',2);
    PRAGMA user_version=5;`);
  container.close();
  const reopened = createVaultContainer(config, testLogger(config), { keyProvider: new StaticKeyProvider() });
  t.after(() => reopened.close());
  assert.equal(reopened.connector.diagnostics().schemaVersion, 11);
  assert.deepEqual(reopened.vault.queryReadOnly('SELECT wallet_address, source, placeholder, value FROM placeholders'), [
    { wallet_address: null, source: 'USER', placeholder: '<Placeholder_Number1>', value: '10.0' },
  ]);
  assert.equal(reopened.vault.reserveIndex({ userId: 'u', sessionId: 's', source: 'USER' }, 'number').index, 2);
});

test('saveNumberPlaceholder allocates atomically with source USER and null wallet_address', (t) => {
  const { vault } = setup(t);
  const first = vault.saveNumberPlaceholder({ userId: 'user-a', sessionId: 'session-a', source: 'USER' }, '42.5');
  const second = vault.saveNumberPlaceholder({ userId: 'user-a', sessionId: 'session-a', source: 'USER' }, '100');
  assert.equal(first, '<Placeholder_Number1>');
  assert.equal(second, '<Placeholder_Number2>');
  assert.deepEqual(
    vault.queryReadOnly('SELECT wallet_address, source, placeholder, value FROM placeholders ORDER BY placeholder'),
    [
      { wallet_address: null, source: 'USER', placeholder: '<Placeholder_Number1>', value: '42.5' },
      { wallet_address: null, source: 'USER', placeholder: '<Placeholder_Number2>', value: '100' },
    ],
  );
  assert.equal(vault.findMappingsByName({ userId: 'user-a', sessionId: 'session-a', source: 'USER' }, [first]).length, 1);
  assert.equal(vault.findMappingsByName({ userId: 'user-a', sessionId: 'session-a', source: 'EXTERNAL' }, [first]).length, 0);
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

test('v6 resolution rows migrate into placeholders before the old table is dropped', (t) => {
  const { config, container } = setup(t);
  const db = container.connector.db;
  db.exec(`CREATE TABLE tool_resolutions (id INTEGER PRIMARY KEY, user_id TEXT, session_id TEXT,
    source TEXT, source_placeholder TEXT, resolved_placeholder TEXT, resolved_value TEXT,
    tag TEXT, resolver TEXT, created_at REAL);
    INSERT INTO tool_resolutions VALUES (1,'u','s','USER','<Placeholder_Contact_name1>',
    '<Resolved1>','0x2222222222222222222222222222222222222222','contact_name','phonebook',1);
    PRAGMA user_version=6;`);
  container.close();
  const migrated = createVaultContainer(config, testLogger(config), { keyProvider: new StaticKeyProvider() });
  t.after(() => migrated.close());
  assert.equal(migrated.connector.diagnostics().schemaVersion, 11);
  assert.deepEqual(migrated.connector.diagnostics().tables, ['placeholders', 'session_placeholder_counters']);
  assert.equal(migrated.vault.findMappingsByName({ userId: 'u', sessionId: 's', source: 'USER' }, ['<Resolved1>'])[0]?.placeholder_value,
    '0x2222222222222222222222222222222222222222');
});

test('v7 placeholders migrate to v8 with explicit source and nullable wallet_address', (t) => {
  const { config, container } = setup(t);
  const db = container.connector.db;
  db.exec(`DROP TABLE placeholders;
    CREATE TABLE placeholders (
      user_id TEXT NOT NULL COLLATE BINARY,
      session_id TEXT NOT NULL COLLATE BINARY,
      wallet_address TEXT COLLATE BINARY,
      placeholder TEXT NOT NULL COLLATE BINARY,
      value TEXT NOT NULL COLLATE BINARY,
      PRIMARY KEY(user_id, session_id, placeholder)
    );
    INSERT INTO placeholders VALUES
      ('u', 's', '', '<Placeholder_Number1>', '10'),
      ('u', 's', '0x1111111111111111111111111111111111111111', '<Placeholder_Public_address1>', '0x2222222222222222222222222222222222222222'),
      ('u', 's', NULL, '<Placeholder_Number2>', '99');
    PRAGMA user_version=7;`);
  container.close();

  const migrated = createVaultContainer(config, testLogger(config), { keyProvider: new StaticKeyProvider() });
  t.after(() => migrated.close());
  assert.equal(migrated.connector.diagnostics().schemaVersion, 11);
  assert.deepEqual(
    migrated.vault.queryReadOnly('SELECT wallet_address, source, placeholder, value FROM placeholders ORDER BY placeholder'),
    [
      { wallet_address: null, source: 'USER', placeholder: '<Placeholder_Number1>', value: '10' },
      { wallet_address: null, source: 'EXTERNAL', placeholder: '<Placeholder_Number2>', value: '99' },
      {
        wallet_address: '0x1111111111111111111111111111111111111111',
        source: 'USER',
        placeholder: '<Placeholder_Public_address1>',
        value: '0x2222222222222222222222222222222222222222',
      },
    ],
  );
});

test('rejects duplicate identities and mixed scopes without writing', (t) => {
  const { vault } = setup(t);
  assert.throws(() => vault.resolveMappings([id('number', '1'), id('number', '1')]), (e: unknown) => e instanceof VaultError && e.code === 'DUPLICATE_MAPPING_IDENTITY');
  assert.throws(
    () => vault.resolveMappings([id('number', '1'), id('number', '2', { promptId: 'other' })]),
    (e: unknown) => e instanceof VaultError && e.code === 'MAPPING_SCOPE_MISMATCH',
  );
  assert.equal(vault.countRows().placeholders, 0);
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
  assert.deepEqual(ro.vault.queryReadOnly('SELECT placeholder, value FROM placeholders'), [
    { placeholder: '<Placeholder_Phone_number1>', value: '+911234567890' },
  ]);
  assert.throws(() => ro.vault.queryReadOnly('DELETE FROM placeholders'), /VAULT_QUERY_NOT_READONLY/);
});

// ─── reserveIndex: reference_calculator result names from the shared counter ───

const SCOPE_A = { userId: 'user-a', sessionId: 'session-a', source: 'USER' as const };

test('reserveIndex takes the next number from the same counter the firewall allocates from', (t) => {
  const { vault } = setup(t);
  vault.resolveMappings([id('number', '5'), id('number', '10')]); // <Placeholder_Number1>, <Placeholder_Number2>

  assert.deepEqual(vault.reserveIndex(SCOPE_A, 'number'), { index: 3, placeholderName: '<Placeholder_Number3>' });

  // The firewall's next allocation skips the reserved index.
  const [next] = vault.resolveMappings([id('number', '20', { promptId: 'prompt-b' })]);
  assert.equal(next!.placeholderName, '<Placeholder_Number4>');
  assert.equal(vault.reserveIndex(SCOPE_A, 'number').placeholderName, '<Placeholder_Number5>');
});

test('reserveIndex starts at 1 in a new session and stores no mapping', (t) => {
  const { vault } = setup(t);
  assert.equal(vault.reserveIndex(SCOPE_A, 'number').placeholderName, '<Placeholder_Number1>');
  assert.deepEqual(vault.findMappingsByName(SCOPE_A, ['<Placeholder_Number1>']), []);
  // A later firewall value does not take index 1.
  const [m] = vault.resolveMappings([id('number', '5')]);
  assert.equal(m!.placeholderName, '<Placeholder_Number2>');
});

test('reserveIndex counters are per user, session and category', (t) => {
  const { vault } = setup(t);
  assert.equal(vault.reserveIndex(SCOPE_A, 'number').index, 1);
  assert.equal(vault.reserveIndex(SCOPE_A, 'number').index, 2);
  assert.equal(vault.reserveIndex({ ...SCOPE_A, sessionId: 'session-b' }, 'number').index, 1);
  assert.equal(vault.reserveIndex({ ...SCOPE_A, userId: 'user-b' }, 'number').index, 1);
  assert.equal(vault.reserveIndex({ ...SCOPE_A, source: 'EXTERNAL' }, 'number').index, 3);
  assert.deepEqual(vault.reserveIndex(SCOPE_A, 'ethereum_name'), { index: 1, placeholderName: '<Placeholder_Eth_name1>' });
});

test('reserveIndex rejects an invalid scope or category without touching the counter', (t) => {
  const { vault } = setup(t);
  const bad = [
    [{ ...SCOPE_A, userId: ' ' }, 'number'],
    [{ ...SCOPE_A, sessionId: '' }, 'number'],
    [{ ...SCOPE_A, source: 'TOOL' }, 'number'],
    [SCOPE_A, 'not_a_category'],
  ] as const;
  for (const [scope, category] of bad) {
    assert.throws(
      () => vault.reserveIndex(scope as never, category as never),
      (e: unknown) => e instanceof VaultError && e.code === 'PLACEHOLDER_FORMAT_INVALID',
    );
  }
  assert.equal(vault.reserveIndex(SCOPE_A, 'number').index, 1);
});

test('reserveIndex fails closed on a read-only vault', (t) => {
  const { config, keys, vault } = setup(t);
  vault.resolveMappings([id('number', '5')]); // creates the database
  const ro = createVaultContainer(config, testLogger(config), { keyProvider: keys, readonly: true });
  t.after(() => ro.close());
  assert.throws(
    () => ro.vault.reserveIndex(SCOPE_A, 'number'),
    (e: unknown) => e instanceof VaultError && e.code === 'PLACEHOLDER_STORAGE_FAILED',
  );
});

test('keeps the words the user typed for their own placeholders, never for external ones', (t) => {
  const { vault } = setup(t);
  vault.resolveMappings([
    id('contact_name', 'shreya', { displayValue: 'Shreya' }),
    id('number', '5'),
  ]);
  vault.resolveMappings([id('public_address', '0xabc0000000000000000000000000000000000001', { source: 'EXTERNAL', promptId: 'p-ext', displayValue: 'ignored' })]);
  const scope = { userId: 'user-a', sessionId: 'session-a', source: 'USER' as const };
  const rows = vault.findMappingsByName(scope, ['<PlaceholderContactName1>', '<Placeholder_Number1>']);
  assert.deepEqual(rows.map((r) => [r.placeholder_name, r.display_value]), [
    ['<PlaceholderContactName1>', 'Shreya'],
    ['<Placeholder_Number1>', null],
  ]);
  const external = vault.findMappingsByName({ ...scope, source: 'EXTERNAL' }, ['<Placeholder_Public_address1>']);
  assert.equal(external[0]?.display_value, null);
});

test('a v10 vault gains display_value in place without losing rows', (t) => {
  const { config, container } = setup(t);
  const db = container.connector.db;
  db.exec(`INSERT INTO placeholders (user_id, session_id, wallet_address, source, placeholder, value)
    VALUES ('u','s',NULL,'USER','<Placeholder_Number1>','10');
    ALTER TABLE placeholders DROP COLUMN display_value;
    PRAGMA user_version=10;`);
  container.close();
  const migrated = createVaultContainer(config, testLogger(config), { keyProvider: new StaticKeyProvider() });
  t.after(() => migrated.close());
  assert.equal(migrated.connector.diagnostics().schemaVersion, 11);
  assert.deepEqual(migrated.vault.queryReadOnly('SELECT placeholder, value, display_value FROM placeholders'), [
    { placeholder: '<Placeholder_Number1>', value: '10', display_value: null },
  ]);
});
