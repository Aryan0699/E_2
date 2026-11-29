import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3-multiple-ciphers';

import { APP_MIGRATIONS } from '../../../src/db/migrations/index.js';
import { reconcileLegacyPolicyMigration28 } from '../../../src/db/migrations/reconcile-legacy-policy.js';
import { runMigrations } from '../../../src/db/migrations.js';
import { testConfig, testLogger } from '../../helpers.js';

test('migration 17 preserves old policies and keys new rows by user and wallet', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.slice(0, 16), logger);
  const wallet = '0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa';
  const policyJson = JSON.stringify({ version: '1' });
  db.prepare('INSERT INTO user_policy_configs (user_id, policy_json, updated_at) VALUES (?, ?, ?)')
    .run(wallet, policyJson, 123);

  assert.deepEqual(runMigrations(db, APP_MIGRATIONS.slice(0, 17), logger), [17]);
  assert.deepEqual(db.prepare('SELECT user_id, wallet_id, policy_json, updated_at FROM user_policy_configs').all(), [
    { user_id: wallet, wallet_id: wallet.toLowerCase(), policy_json: policyJson, updated_at: 123 },
  ]);
  db.prepare('INSERT INTO user_policy_configs (user_id, wallet_id, policy_json, updated_at) VALUES (?, ?, ?, ?)')
    .run(wallet, '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', policyJson, 124);
  assert.equal((db.prepare('SELECT count(*) AS total FROM user_policy_configs WHERE user_id = ?').get(wallet) as { total: number }).total, 2);
});

test('migration 19 moves user-wide limits into the existing policy table', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.slice(0, 17), logger);
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS.slice(0, 18), logger), [18]);
  db.prepare('INSERT INTO user_across_wallet_limits (user_id, limits_json, updated_at) VALUES (?, ?, ?)')
    .run('alice', '{"version":"1","dailyTransLimitAcrossWallets":[],"monthlyTransLimitAcrossWallets":[]}', 123);
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS, logger), [19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32]);
  assert.deepEqual(db.prepare('SELECT user_id, wallet_address, policy_json, updated_at FROM user_policy_configs WHERE user_id = ?').all('alice'), [
    { user_id: 'alice', wallet_address: '*', policy_json: '{"version":"1","dailyTransLimitAcrossWallets":[],"monthlyTransLimitAcrossWallets":[]}', updated_at: 123 },
  ]);
  assert.equal((db.prepare("SELECT count(*) AS total FROM sqlite_master WHERE type = 'table' AND name = 'user_across_wallet_limits'").get() as { total: number }).total, 0);
});

test('migration 29 retains wallet and across-wallet policies under wallet_address', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.slice(0, 28), logger);
  const address = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const walletPolicy = '{"version":"1","supportedOperations":["native_transfer"]}';
  const acrossPolicy = '{"version":"1","dailyTransLimitAcrossWallets":[]}';
  const insert = db.prepare('INSERT INTO user_policy_configs (user_id, wallet_id, policy_json, updated_at) VALUES (?, ?, ?, ?)');
  insert.run('alice', address, walletPolicy, 123);
  insert.run('alice', '*', acrossPolicy, 124);

  assert.deepEqual(runMigrations(db, APP_MIGRATIONS, logger), [29, 30, 31, 32]);
  assert.deepEqual(db.prepare('SELECT wallet_address, policy_json, updated_at FROM user_policy_configs WHERE user_id = ? ORDER BY wallet_address').all('alice'), [
    { wallet_address: '*', policy_json: acrossPolicy, updated_at: 124 },
    { wallet_address: address, policy_json: walletPolicy, updated_at: 123 },
  ]);
});

test('legacy policy migration 28 is reconciled without losing wallet policies', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.slice(0, 27), logger);
  const address = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const policyJson = '{"version":"1","supportedOperations":["native_transfer"]}';
  db.prepare('INSERT INTO user_policy_configs (user_id, wallet_id, policy_json, updated_at) VALUES (?, ?, ?, ?)')
    .run('alice', address, policyJson, 123);
  db.exec('ALTER TABLE user_policy_configs RENAME COLUMN wallet_id TO wallet_address');
  db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
    .run(28, 'name_policy_wallet_address', 456);

  assert.equal(reconcileLegacyPolicyMigration28(db), true);
  assert.equal(reconcileLegacyPolicyMigration28(db), false);
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS, logger), [30, 31, 32]);
  assert.deepEqual(db.prepare('SELECT wallet_address, policy_json, updated_at FROM user_policy_configs WHERE user_id = ?').get('alice'),
    { wallet_address: address, policy_json: policyJson, updated_at: 123 });
  assert.deepEqual(db.prepare('SELECT version, name FROM schema_migrations WHERE version >= 28 ORDER BY version').all(), [
    { version: 28, name: 'execution_ticket_snapshots' },
    { version: 29, name: 'name_policy_wallet_address' },
    { version: 30, name: 'confirmed_token_spending' },
    { version: 31, name: 'transaction_intent_review' },
    { version: 32, name: 'transaction_wallet_progress' },
  ]);
  assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'execution_ticket_snapshots'").get());
});

test('legacy migration reconciliation refuses an unexpected schema', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.slice(0, 27), logger);
  db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
    .run(28, 'name_policy_wallet_address', 456);
  assert.throws(() => reconcileLegacyPolicyMigration28(db), /unexpected schema/);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'execution_ticket_snapshots'").get(), undefined);
  assert.deepEqual(db.prepare('SELECT name FROM schema_migrations WHERE version = 28').get(),
    { name: 'name_policy_wallet_address' });
});
