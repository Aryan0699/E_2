import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3-multiple-ciphers';
import { APP_MIGRATIONS } from '../../../src/db/migrations/index.js';
import { reconcileSmartContractMergeFork } from '../../../src/db/migrations/reconcile-smart-contract-fork.js';
import { MigrationError, runMigrations } from '../../../src/db/migrations.js';
import { testConfig, testLogger } from '../../helpers.js';

const FORKED = ['smart_contracts', 'contract_artifacts_user_origin', 'contract_chat_flows', 'contract_artifacts_turn_id'];

/** A database as the pre-merge smart-contract branch left it: 1-42 shared, then its own 43+. */
function forkedDb(t: { after: (fn: () => void) => void }, tail = FORKED.length) {
  const db = new Database(':memory:');
  db.pragma('foreign_keys=ON');
  t.after(() => db.close());
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.filter((m) => m.version <= 42), logger);
  const insert = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
  for (const [index, name] of FORKED.slice(0, tail).entries()) {
    const code = APP_MIGRATIONS.find((m) => m.name === name);
    assert.ok(code, `missing migration ${name}`);
    code.up(db);
    insert.run(43 + index, name, 1000 + index);
  }
  return { db, logger };
}

test('reconciles the forked 43-46 rows and applies the missing chat_attachments', (t) => {
  const { db, logger } = forkedDb(t);
  assert.equal(reconcileSmartContractMergeFork(db), true);

  assert.deepEqual(
    db.prepare('SELECT version, name, applied_at FROM schema_migrations WHERE version >= 43 ORDER BY version').all()
      .map((r: any) => [r.version, r.name, r.applied_at >= 1000]),
    [[43, 'chat_attachments', true], [44, 'smart_contracts', true], [45, 'contract_artifacts_user_origin', true],
     [46, 'contract_chat_flows', true], [47, 'contract_artifacts_turn_id', true]],
  );
  // applied_at of the shifted rows is preserved.
  assert.equal((db.prepare("SELECT applied_at FROM schema_migrations WHERE name = 'smart_contracts'").get() as any).applied_at, 1000);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'chat_attachments'").get());
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'chat_attachment_deletes'").get());
  assert.deepEqual(db.pragma('foreign_key_check'), []);

  // The normal run then applies only migrations newer than the fork (48+), and the reconciler is idempotent.
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS, logger), APP_MIGRATIONS.filter((m) => m.version > 47).map((m) => m.version));
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS, logger), []);
  assert.equal(reconcileSmartContractMergeFork(db), false);
});

test('reconciles a fork that stopped partway through the branch', (t) => {
  const { db, logger } = forkedDb(t, 2);
  assert.equal(reconcileSmartContractMergeFork(db), true);
  assert.deepEqual(
    db.prepare('SELECT version, name FROM schema_migrations WHERE version >= 43 ORDER BY version').all(),
    [{ version: 43, name: 'chat_attachments' }, { version: 44, name: 'smart_contracts' },
     { version: 45, name: 'contract_artifacts_user_origin' }],
  );
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS, logger), APP_MIGRATIONS.filter((m) => m.version >= 46).map((m) => m.version));
});

test('leaves an already-merged database alone', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS, logger);
  assert.equal(reconcileSmartContractMergeFork(db), false);
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS, logger), []);
});

test('refuses a fork that already has the chat_attachments tables', (t) => {
  const { db } = forkedDb(t);
  db.exec('CREATE TABLE chat_attachments (id TEXT PRIMARY KEY)');
  assert.throws(() => reconcileSmartContractMergeFork(db), (error: unknown) =>
    error instanceof MigrationError && error.code === 'MIGRATION_NAME_MISMATCH');
  // Nothing was committed.
  assert.equal((db.prepare("SELECT name FROM schema_migrations WHERE version = 43").get() as any).name, 'smart_contracts');
});

test('ignores an unrelated mismatch at 43', (t) => {
  const { db } = forkedDb(t, 1);
  db.prepare("UPDATE schema_migrations SET name = 'something_else' WHERE version = 43").run();
  assert.equal(reconcileSmartContractMergeFork(db), false);
});
