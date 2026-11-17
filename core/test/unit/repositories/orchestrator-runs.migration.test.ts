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

test('migration 13 moves ticket JSON to the run: every old ticket stays readable, no JSON column left on tickets', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.slice(0, 11), logger);

  const requests = [{ stepIndex: 1, chainId: 1, from: '0x01', to: '0x02', value: '5', data: '0x' }];
  const simulation = { simulation: { chainId: 1, steps: 1 }, steps: [], total: { nativeChange: '-5' } };
  const plan = { originalStepCount: 1, keptSteps: [1], droppedSteps: [] };
  const handoff = { intentHash: '0xaa', chainId: 1, simulatedBlock: '7', account: { type: 'eoa', address: '0x01' }, transactionRequests: requests, plan };
  const insertRun = db.prepare(`INSERT INTO orchestrator_runs (id, user_id, session_id, request_id, status, intent_hash, raw_json, final_json, created_at)
    VALUES (?, 'user-1', 'session-1', ?, 'awaiting_signature', '0xaa', '{}', ?, 1000)`);
  const insertTicket = db.prepare(`INSERT INTO execution_tickets (id, user_id, session_id, request_id, status, intent_hash, chain_id,
      account_type, account_address, step_count, executed_steps, reason_code, requests_json, simulated_block, simulation_json, plan_json,
      created_at, updated_at, expires_at)
    VALUES (?, 'user-1', 'session-1', ?, 'awaiting_approval', '0xaa', 1, 'eoa', '0x01', 1, 0, NULL, ?, '7', ?, ?, 1000, 1000, 2000)`);
  const ticketJson = [JSON.stringify(requests), JSON.stringify(simulation), JSON.stringify(plan)] as const;

  // complete: the run already holds handoff + simulation (every ticket made by recordPreparedRun)
  const completeFinal = { runId: 'complete', steps: [], handoff, simulation, result: { status: 'awaiting_signature' } };
  insertRun.run('complete', 'r-complete', JSON.stringify(completeFinal));
  insertTicket.run('complete', 'r-complete', ...ticketJson);
  // bare: the run row exists without handoff/simulation
  insertRun.run('bare', 'r-bare', '{"runId":"bare","steps":[]}');
  insertTicket.run('bare', 'r-bare', ...ticketJson);
  // orphan: a ticket with no run row (made by createExecutionTicket directly)
  insertTicket.run('orphan', 'r-orphan', ...ticketJson);

  assert.deepEqual(runMigrations(db, APP_MIGRATIONS.slice(0, 13), logger), [12, 13]);

  const ticketColumns = (db.prepare("SELECT name FROM pragma_table_info('execution_tickets') WHERE name LIKE '%_json'").all() as Array<{ name: string }>);
  assert.deepEqual(ticketColumns, []);
  const read = db.prepare(`SELECT json_extract(r.final_json, '$.handoff.transactionRequests') AS requests,
      json_extract(r.final_json, '$.simulation') AS simulation, json_extract(r.final_json, '$.handoff.plan') AS plan
    FROM execution_tickets t JOIN orchestrator_runs r ON r.id = t.id WHERE t.id = ?`);
  for (const id of ['complete', 'bare', 'orphan']) {
    const row = read.get(id) as { requests: string; simulation: string; plan: string } | undefined;
    assert.ok(row, `${id} joins its run`);
    assert.deepEqual(JSON.parse(row.requests), requests, `${id} requests`);
    assert.deepEqual(JSON.parse(row.simulation), simulation, `${id} simulation`);
    assert.deepEqual(JSON.parse(row.plan), plan, `${id} plan`);
  }
  const complete = db.prepare('SELECT final_json FROM orchestrator_runs WHERE id = ?').get('complete') as { final_json: string };
  assert.deepEqual(JSON.parse(complete.final_json), completeFinal, 'a complete run is left untouched');
});

test('migration 14 creates execution_results and backfills tickets that were already final', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.slice(0, 13), logger);

  const final = JSON.stringify({ runId: 'x', steps: [], handoff: { transactionRequests: [] } });
  const insertRun = db.prepare(`INSERT INTO orchestrator_runs (id, user_id, session_id, request_id, status, intent_hash, raw_json, final_json, created_at)
    VALUES (?, 'user-1', 'session-1', ?, 'awaiting_signature', '0xaa', '{}', ?, 1000)`);
  const insertTicket = db.prepare(`INSERT INTO execution_tickets (id, user_id, session_id, request_id, status, intent_hash, chain_id,
      account_type, account_address, step_count, executed_steps, reason_code, simulated_block, created_at, updated_at, expires_at)
    VALUES (?, 'user-1', 'session-1', ?, ?, '0xaa', 1, 'eoa', '0x01', 2, ?, ?, '7', 1000, ?, 2000)`);
  insertRun.run('done', 'r-done', final);
  insertTicket.run('done', 'r-done', 'succeeded', 2, null, 1500);
  insertRun.run('open', 'r-open', final);
  insertTicket.run('open', 'r-open', 'executing', 1, null, 1400);
  const insertStep = db.prepare(`INSERT INTO execution_ticket_steps (ticket_id, step_index, tx_hash, status, block_number, nonce, reason_code, created_at, updated_at)
    VALUES ('done', ?, ?, 'confirmed', ?, ?, NULL, 1200, 1300)`);
  insertStep.run(2, '0xbb', '9', 1);
  insertStep.run(1, '0xaa', '8', 0);

  assert.deepEqual(runMigrations(db, APP_MIGRATIONS.slice(0, 14), logger), [14]);

  const rows = db.prepare('SELECT ticket_id, status, result_json, created_at FROM execution_results').all() as
    Array<{ ticket_id: string; status: string; result_json: string; created_at: number }>;
  assert.equal(rows.length, 1, 'only the finished ticket gets a result');
  const row = rows[0]!;
  assert.equal(row.ticket_id, 'done');
  assert.equal(row.status, 'succeeded');
  assert.equal(row.created_at, 1500);
  const result = JSON.parse(row.result_json);
  assert.equal(result.executedSteps, 2);
  assert.equal(result.finishedAt, 1500);
  assert.deepEqual(result.steps.map((step: { stepIndex: number; txHash: string }) => [step.stepIndex, step.txHash]), [[1, '0xaa'], [2, '0xbb']]);
});
