import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { createVaultContainer } from '../../../src/container.js';
import { closeDatabase, initDatabase } from '../../../src/db/index.js';
import { APP_MIGRATIONS } from '../../../src/db/migrations/index.js';
import { migrateCalculatorReferencesToVault } from '../../../src/db/migrations/migrate-calculator-references.js';
import { StaticKeyProvider, tempDir, testConfig, testLogger } from '../../helpers.js';

test('migrates scoped calculator_references into vault placeholders, skips legacy unscoped rows, and drops table', (t) => {
  const dir = tempDir(t);
  const config = testConfig({
    APP_DB_PATH: path.join(dir, 'app.db'),
    VAULT_DB_PATH: path.join(dir, 'vault.db'),
  });
  const logger = testLogger(config);
  const keys = new StaticKeyProvider();

  // Initialize app.db only up to v29 so calculator_references still exists.
  const preMigrations = APP_MIGRATIONS.filter((m) => m.version <= 29);
  const appDb = initDatabase({ config, logger, keyProvider: keys, migrations: preMigrations });
  t.after(() => closeDatabase());

  appDb.exec(`
    INSERT INTO calculator_references (name, value, created_at, user_id, session_id) VALUES
      ('<Placeholder_Number4>', 0.30000000000000004, 1000, 'u1', 's1'),
      ('<Placeholder_Number7>', 1e21, 1001, 'u1', 's1'),
      ('calc_legacy123', 42, 1002, 'u1', 's1'),
      ('<Placeholder_Number1>', 99, 1003, NULL, NULL);
  `);

  const vaultContainer = createVaultContainer(config, logger, { keyProvider: keys });
  t.after(() => vaultContainer.close());

  // Run twice to verify idempotency.
  migrateCalculatorReferencesToVault(appDb, vaultContainer.vault, logger);
  migrateCalculatorReferencesToVault(appDb, vaultContainer.vault, logger);

  const migrated = vaultContainer.vault.findMappingsByName(
    { userId: 'u1', sessionId: 's1', source: 'USER' },
    ['<Placeholder_Number4>', '<Placeholder_Number7>'],
  );
  assert.equal(migrated.length, 2);
  assert.equal(migrated[0]!.placeholder_value, '0.3');
  assert.equal(migrated[0]!.wallet_address, null);
  assert.equal(migrated[0]!.source, 'USER');
  assert.equal(migrated[1]!.placeholder_value, '1000000000000000000000');

  // Counter must be bumped past the highest imported index (7 -> next_index = 8).
  const nextRef = vaultContainer.vault.saveNumberPlaceholder(
    { userId: 'u1', sessionId: 's1', source: 'USER' },
    '123',
  );
  assert.equal(nextRef, '<Placeholder_Number8>');

  // Close and reopen with full migrations (including v30) and vault.
  closeDatabase();
  const reopenedDb = initDatabase({ config, logger, keyProvider: keys, vault: vaultContainer.vault });
  const stillExists = reopenedDb
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='calculator_references'")
    .get();
  assert.equal(stillExists, undefined);
});

test('conflicting existing placeholder value aborts migration without overwriting or dropping calculator_references', (t) => {
  const dir = tempDir(t);
  const config = testConfig({
    APP_DB_PATH: path.join(dir, 'app.db'),
    VAULT_DB_PATH: path.join(dir, 'vault.db'),
  });
  const logger = testLogger(config);
  const keys = new StaticKeyProvider();

  const preMigrations = APP_MIGRATIONS.filter((m) => m.version <= 29);
  const appDb = initDatabase({ config, logger, keyProvider: keys, migrations: preMigrations });
  t.after(() => closeDatabase());

  appDb.exec(`
    INSERT INTO calculator_references (name, value, created_at, user_id, session_id) VALUES
      ('<Placeholder_Number1>', 42, 1000, 'u1', 's1');
  `);

  const vaultContainer = createVaultContainer(config, logger, { keyProvider: keys });
  t.after(() => vaultContainer.close());
  vaultContainer.vault.saveNumberPlaceholder({ userId: 'u1', sessionId: 's1', source: 'USER' }, '999');

  assert.throws(
    () => migrateCalculatorReferencesToVault(appDb, vaultContainer.vault, logger),
    /Calculator reference migration verification failed/,
  );

  // Existing vault value must not be overwritten, and calculator_references must still exist.
  const existing = vaultContainer.vault.findMappingsByName(
    { userId: 'u1', sessionId: 's1', source: 'USER' },
    ['<Placeholder_Number1>'],
  );
  assert.equal(existing[0]?.placeholder_value, '999');
  const stillExists = appDb
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='calculator_references'")
    .get();
  assert.ok(stillExists);
});
