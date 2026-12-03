import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3-multiple-ciphers';
import { APP_MIGRATIONS } from '../../../src/db/migrations/index.js';
import { reconcileBlockedChatFork } from '../../../src/db/migrations/reconcile-blocked-chat-fork.js';
import { runMigrations } from '../../../src/db/migrations.js';
import { testConfig, testLogger } from '../../helpers.js';

test('reconciles the old blocked-chat migration without rerunning it or losing data', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.filter((migration) => migration.version <= 43), logger);
  const cleanup = APP_MIGRATIONS.find((migration) => migration.version === 48)!;
  cleanup.up(db);
  db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (44, ?, 1234)').run(cleanup.name);

  assert.equal(reconcileBlockedChatFork(db), true);
  assert.deepEqual(db.prepare('SELECT version, name, applied_at FROM schema_migrations WHERE version = 48').get(),
    { version: 48, name: cleanup.name, applied_at: 1234 });
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS, logger),
    APP_MIGRATIONS.filter((migration) => migration.version >= 44 && migration.version !== 48)
      .map((migration) => migration.version));
  assert.equal(reconcileBlockedChatFork(db), false);
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS, logger), []);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'contract_artifacts'").get());
});

test('does not alter an unrelated migration history', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.filter((migration) => migration.version <= 43), logger);
  db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (44, 'unknown_fork', 1234)").run();
  assert.equal(reconcileBlockedChatFork(db), false);
  assert.deepEqual(db.prepare('SELECT version, name FROM schema_migrations WHERE version = 44').get(),
    { version: 44, name: 'unknown_fork' });
});
