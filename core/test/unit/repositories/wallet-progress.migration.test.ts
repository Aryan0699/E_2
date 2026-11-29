import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3-multiple-ciphers';
import { APP_MIGRATIONS } from '../../../src/db/migrations/index.js';
import { runMigrations } from '../../../src/db/migrations.js';
import { testConfig, testLogger } from '../../helpers.js';

test('migration 32 preserves linked transactions, hashes, receipt evidence and foreign keys', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.pragma('foreign_keys = ON');
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.filter((migration) => migration.version < 32), logger);
  db.exec(`INSERT INTO simulation_results (id,user_id,session_id,request_id,status,raw_json,final_json,created_at)
    VALUES ('sim','user','session','request','awaiting_signature','{}','{}',1);
    INSERT INTO trxn_status (id,chain_id,to_address,value,data,status,tx_hash,token_spending_json,created_at,updated_at)
    VALUES ('txn',1,'address','123','0x','confirmed','hash','{"token":"42"}',1,2);
    INSERT INTO execution_trxn_reference (execution_id,trxn_id,step_index,user_id,session_id,execution_status,step_count,executed_steps,expires_at,created_at,updated_at)
    VALUES ('sim','txn',1,'user','session','succeeded',1,1,100,1,2);`);
  const before = db.prepare('SELECT * FROM trxn_status').all();
  const refs = db.prepare('SELECT * FROM execution_trxn_reference').all();
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS, logger), [32]);
  assert.deepEqual(db.prepare('SELECT * FROM trxn_status').all(), before);
  assert.deepEqual(db.prepare('SELECT * FROM execution_trxn_reference').all(), refs);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  db.exec("UPDATE execution_trxn_reference SET execution_status = 'partially_succeeded'; UPDATE trxn_status SET status = 'skipped';");
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS, logger), []);
});
