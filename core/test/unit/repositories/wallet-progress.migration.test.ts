import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3-multiple-ciphers';
import { APP_MIGRATIONS } from '../../../src/db/migrations/index.js';
import { runMigrations } from '../../../src/db/migrations.js';
import { testConfig, testLogger } from '../../helpers.js';

/** The versions `runMigrations` will apply from `version` onwards, so tests do not hardcode the tail. */
const versionsFrom = (version: number): number[] =>
  APP_MIGRATIONS.filter((m) => m.version >= version).map((m) => m.version);


test('migration 39 preserves linked transactions, hashes, receipt evidence and foreign keys', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.pragma('foreign_keys = ON');
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.filter((migration) => migration.version < 39), logger);
  db.exec(`INSERT INTO simulation_results (id,user_id,session_id,request_id,status,raw_json,final_json,created_at)
    VALUES ('sim','user','session','request','awaiting_signature','{}','{}',1);
    INSERT INTO trxn_status (id,chain_id,to_address,value,data,status,tx_hash,token_spending_json,created_at,updated_at)
    VALUES ('txn',1,'address','123','0x','confirmed','hash','{"token":"42"}',1,2);
    INSERT INTO execution_trxn_reference (execution_id,trxn_id,step_index,user_id,session_id,execution_status,step_count,executed_steps,expires_at,created_at,updated_at)
    VALUES ('sim','txn',1,'user','session','succeeded',1,1,100,1,2);`);
  const before = db.prepare('SELECT * FROM trxn_status').all();
  const refs = db.prepare('SELECT * FROM execution_trxn_reference').all();
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS, logger), versionsFrom(39));
  assert.deepEqual(db.prepare('SELECT * FROM trxn_status').all(), before);
  assert.deepEqual(db.prepare('SELECT * FROM execution_trxn_reference').all(), refs);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  db.exec("UPDATE execution_trxn_reference SET execution_status = 'partially_succeeded'; UPDATE trxn_status SET status = 'skipped';");
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS, logger), []);
});


test('upgrading branch migration 36 preserves sessions, trace, autopay and interrupted wallet attempts', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.pragma('foreign_keys = ON');
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.filter((migration) => migration.version <= 36), logger);
  db.exec(`INSERT INTO users (user_id,username,password_hash,created_at) VALUES ('user','tester','test-password-hash',1);
    INSERT INTO agent_sessions (id,created_at,updated_at,title) VALUES ('session',1,2,'Existing chat');
    INSERT INTO chat_trace_events (user_id,chat_session_id,turn_id,kind,payload_json,created_at)
      VALUES ('user','session','turn','tool','{"label":"existing trace"}',2);
    INSERT INTO autopay_wallets (id,user_id,chain_id,address,enc_version,kek_id,kdf_json,wrap_salt,wrapped_dek,key_ciphertext,created_at)
      VALUES ('wallet','user',1,'0x1111111111111111111111111111111111111111',2,'test','{}','salt','wrapped','ciphertext',1);
    INSERT INTO simulation_results (id,user_id,session_id,request_id,status,raw_json,final_json,created_at)
      VALUES ('sim','user','session','request','awaiting_signature','{}',
        '{"handoff":{"chainId":1,"account":{"type":"eoa","address":"0x1111111111111111111111111111111111111111"}}}',1);
    INSERT INTO trxn_status (id,chain_id,to_address,value,data,status,attempt_id,created_at,updated_at)
      VALUES ('txn',1,'destination','123','0x','signing','existing-attempt',1,2);
    INSERT INTO execution_trxn_reference (execution_id,trxn_id,step_index,user_id,session_id,execution_status,step_count,executed_steps,expires_at,created_at,updated_at)
      VALUES ('sim','txn',1,'user','session','executing',1,0,100,1,2);`);
  const tables = ['users','agent_sessions','chat_trace_events','autopay_wallets','trxn_status','execution_trxn_reference'];
  const snapshots = tables.map((table) => ({ table,
    columns: (db.pragma(`table_info(${table})`) as {name: string}[]).map((column) => column.name).join(','),
    rows: db.prepare(`SELECT * FROM ${table}`).all(),
  }));
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS, logger), versionsFrom(37));
  for (const snapshot of snapshots) assert.deepEqual(db.prepare(`SELECT ${snapshot.columns} FROM ${snapshot.table}`).all(), snapshot.rows, snapshot.table);
  assert.deepEqual(db.prepare('SELECT execution_id, step_index, claim_id FROM execution_wallet_claims').all(),
    [{execution_id: 'sim', step_index: 1, claim_id: 'existing-attempt'}]);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
});

test('migration 41 removes step-position caps and preserves live claims and all foreign keys', (t) => {
  const db = new Database(':memory:'); t.after(() => db.close()); db.pragma('foreign_keys = ON');
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.filter((m) => m.version < 41), logger);
  db.exec(`INSERT INTO simulation_results (id,user_id,session_id,request_id,status,raw_json,final_json,created_at)
    VALUES ('sim','u','s','r','awaiting_signature','{}','{}',1);
    INSERT INTO trxn_status (id,chain_id,to_address,value,data,status,attempt_id,created_at,updated_at)
    VALUES ('txn',1,'destination','1','0x','signing','attempt',1,2);
    INSERT INTO execution_trxn_reference (execution_id,trxn_id,step_index,user_id,session_id,execution_status,step_count,executed_steps,expires_at,created_at,updated_at)
    VALUES ('sim','txn',1,'u','s','executing',1,0,100,1,2);
    INSERT INTO execution_wallet_claims VALUES (1,'wallet','sim',1,'request','claim',1);`);
  const claims = db.prepare('SELECT * FROM execution_wallet_claims').all();
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS, logger), versionsFrom(41));
  assert.deepEqual(db.prepare('SELECT * FROM execution_wallet_claims').all(), claims);
  db.exec(`INSERT INTO trxn_status (id,chain_id,to_address,value,status,created_at,updated_at) VALUES ('txn100',1,'destination','1','prepared',1,2);
    INSERT INTO execution_trxn_reference (execution_id,trxn_id,step_index,user_id,session_id,execution_status,step_count,executed_steps,expires_at,created_at,updated_at)
    VALUES ('sim','txn100',100,'u','s','executing',100,0,100,1,2);`);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  assert.throws(() => db.exec("UPDATE execution_trxn_reference SET step_index = 0 WHERE step_index = 100"));
});
