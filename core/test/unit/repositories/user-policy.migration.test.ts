import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3-multiple-ciphers';

import { APP_MIGRATIONS } from '../../../src/db/migrations/index.js';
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

  assert.deepEqual(runMigrations(db, APP_MIGRATIONS, logger), [17]);
  assert.deepEqual(db.prepare('SELECT user_id, wallet_id, policy_json, updated_at FROM user_policy_configs').all(), [
    { user_id: wallet, wallet_id: wallet.toLowerCase(), policy_json: policyJson, updated_at: 123 },
  ]);
  db.prepare('INSERT INTO user_policy_configs (user_id, wallet_id, policy_json, updated_at) VALUES (?, ?, ?, ?)')
    .run(wallet, '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', policyJson, 124);
  assert.equal((db.prepare('SELECT count(*) AS total FROM user_policy_configs WHERE user_id = ?').get(wallet) as { total: number }).total, 2);
});
