import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3-multiple-ciphers';

import { APP_MIGRATIONS } from '../../../src/db/migrations/index.js';
import { runMigrations } from '../../../src/db/migrations.js';
import { testConfig, testLogger } from '../../helpers.js';

test('migration keeps old result inside final_json and removes three redundant JSON columns', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.slice(0, 4), logger);
  const result = { status: 'pre_policy_denied', requestId: 'old-request', stage: 'pre_policy', stepIndex: null, reasonCode: 'prompt_amount_limit_exceeded' };
  db.prepare(`INSERT INTO orchestrator_runs (
    id, user_id, session_id, request_id, status, intent_hash,
    raw_json, final_json, result_json, intent_json, report_json, created_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    'old-run', 'user-1', 'session-1', 'old-request', result.status, null,
    '{"requestId":"old-request"}', '{"runId":"old-run","steps":[]}', JSON.stringify(result), null, null, 1000,
  );

  // Up to v6 (keep_only_raw_and_final_run_json): this test is about that migration. v5 (agent tables) is unrelated;
  // later ones are not applied.
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS.slice(0, 6), logger), [5, 6]);
  const columns = (db.prepare("SELECT name FROM pragma_table_info('orchestrator_runs') WHERE name LIKE '%_json'").all() as Array<{ name: string }>).map((row) => row.name).sort();
  assert.deepEqual(columns, ['final_json', 'raw_json']);
  const row = db.prepare('SELECT raw_json, final_json FROM orchestrator_runs WHERE id = ?').get('old-run') as { raw_json: string; final_json: string };
  assert.deepEqual(JSON.parse(row.raw_json), { requestId: 'old-request' });
  assert.deepEqual(JSON.parse(row.final_json), { runId: 'old-run', steps: [], result });
});
