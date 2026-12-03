import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3-multiple-ciphers';
import { runMigrations } from '../../../src/db/migrations.js';
import { APP_MIGRATIONS } from '../../../src/db/migrations/index.js';
import { reconcileAutopayMigrationNumber } from '../../../src/db/migrations/reconcile-autopay-fork.js';
import { testConfig, testLogger } from '../../helpers.js';

test('a database that ran autopay-v2 before the merge (48 = autopay_vaults) is renumbered and then fully migrated', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.filter((m) => m.version <= 47), logger);
  APP_MIGRATIONS.find((m) => m.name === 'autopay_vaults')!.up(db);
  db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (48, 'autopay_vaults', 1)").run();

  // Without the fix the normal run refuses to start.
  assert.throws(() => runMigrations(db, APP_MIGRATIONS, logger), { code: 'MIGRATION_NAME_MISMATCH' });

  assert.equal(reconcileAutopayMigrationNumber(db), true);
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS, logger), [48, 50, 51, 52], 'upstream 48 and later migrations run; autopay (49) is not recreated');
  assert.deepEqual(db.prepare('SELECT version, name FROM schema_migrations WHERE version >= 48 ORDER BY version').all(),
    [{ version: 48, name: 'withhold_existing_blocked_chat_inputs' }, { version: 49, name: 'autopay_vaults' }, { version: 50, name: 'agent_telemetry' }, { version: 51, name: 'user_api_keys' }, { version: 52, name: 'model_provider_api' }]);
  for (const table of ['autopay_vaults', 'autopay_soft_policies', 'autopay_vault_executions']) {
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table), `${table} kept`);
  }
  assert.equal(reconcileAutopayMigrationNumber(db), false, 'idempotent');
});

test('a normal database is left alone', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  runMigrations(db, APP_MIGRATIONS, testLogger(testConfig({})));
  assert.equal(reconcileAutopayMigrationNumber(db), false);
});

test('saved model keys keep their previous API route after migration', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.filter((m) => m.version <= 51), logger);
  const insert = db.prepare("INSERT INTO user_api_keys (user_id, kind, enc_version, kek_id, sealed, hint, base_url, model, created_at, updated_at) VALUES (?, 'model', 1, 'k', 'sealed', 'hint', ?, 'model', 1, 1)");
  insert.run('openai-user', null);
  insert.run('custom-user', 'https://example.com/v1');
  runMigrations(db, APP_MIGRATIONS, logger);
  assert.deepEqual(db.prepare('SELECT user_id, completion_api FROM user_api_keys ORDER BY user_id').all(), [
    { user_id: 'custom-user', completion_api: 'chat_completions' },
    { user_id: 'openai-user', completion_api: 'responses' },
  ]);
});
