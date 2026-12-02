import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3-multiple-ciphers';
import { APP_MIGRATIONS } from '../../../src/db/migrations/index.js';
import { runMigrations } from '../../../src/db/migrations.js';
import { testConfig, testLogger } from '../../helpers.js';

/** The versions `runMigrations` will apply from `version` onwards, so tests do not hardcode the tail. */
const versionsFrom = (version: number): number[] =>
  APP_MIGRATIONS.filter((m) => m.version >= version).map((m) => m.version);


test('migration 37 preserves old confirmed rows without inventing receipt evidence', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.filter((m) => m.version < 37), logger);
  db.prepare(`INSERT INTO trxn_status (id, chain_id, to_address, value, data, status, created_at, updated_at)
    VALUES ('old', 1, '0x1111111111111111111111111111111111111111', '0', '0x', 'confirmed', 1, 2)`).run();
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS, logger), versionsFrom(37));
  assert.deepEqual(db.prepare('SELECT id, status, updated_at, token_spending_json FROM trxn_status').get(),
    { id: 'old', status: 'confirmed', updated_at: 2, token_spending_json: null });
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS, logger), []);
});
