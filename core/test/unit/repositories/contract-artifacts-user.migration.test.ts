import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3-multiple-ciphers';
import { APP_MIGRATIONS } from '../../../src/db/migrations/index.js';
import { runMigrations } from '../../../src/db/migrations.js';
import { testConfig, testLogger } from '../../helpers.js';

test('migration 44 adds origin user, relabels pasted code and keeps jobs linked', (t) => {
  const db = new Database(':memory:');
  db.pragma('foreign_keys=ON');
  t.after(() => db.close());
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.filter((m) => m.version < 44), logger);
  const add = db.prepare(`INSERT INTO contract_artifacts (id, user_id, session_id, chain_id, owner_address, origin, contract_type,
    spec_json, sources_json, contracts_json, steps_json, expectations_json, reports_json, created_at)
    VALUES (?, 'u', 's', 11155111, '0xabc', 'rag', ?, '{}', '{}', '{}', '[]', '{}', '{}', 1)`);
  add.run('generated', 'custom');
  add.run('pasted', 'user_supplied');
  db.prepare(`INSERT INTO contract_build_jobs (id, user_id, session_id, chain_id, status, request_json, artifact_id, created_at, updated_at)
    VALUES ('job', 'u', 's', 11155111, 'succeeded', '{}', 'generated', 1, 1)`).run();
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS.filter((m) => m.version <= 44), logger), [44]);
  assert.deepEqual(db.prepare('SELECT id, origin FROM contract_artifacts ORDER BY id').all(),
    [{ id: 'generated', origin: 'rag' }, { id: 'pasted', origin: 'user' }]);
  assert.equal((db.prepare("SELECT artifact_id FROM contract_build_jobs WHERE id = 'job'").get() as { artifact_id: string }).artifact_id, 'generated');
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  assert.match(String((db.prepare("SELECT sql FROM sqlite_master WHERE name = 'contract_build_jobs'").get() as { sql: string }).sql), /REFERENCES contract_artifacts\(id\)/);
  assert.throws(() => db.prepare("UPDATE contract_artifacts SET origin = 'other' WHERE id = 'pasted'").run());
});
