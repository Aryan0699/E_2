import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { closeDatabase, execute, initDatabase, queryOne } from '../../../src/db/index.js';
import { transactionHistoryRepository as repository } from '../../../src/repositories/transaction-history.repository.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';

const sender = '0x1111111111111111111111111111111111111111';
const recipient = '0x2222222222222222222222222222222222222222';

function ticket(id: string, userId: string, executionStatus: string, stepStatus: string) {
  const at = Date.now();
  execute(`INSERT INTO simulation_results (id, user_id, session_id, request_id, status, intent_hash, raw_json, final_json, created_at)
           VALUES (?, ?, 'chat', ?, 'awaiting_signature', NULL, '{}', ?, ?)`,
    [id, userId, id, JSON.stringify({ handoff: { chainId: 1, account: { type: 'eoa', address: sender } } }), at]);
  execute(`INSERT INTO trxn_status (id, chain_id, to_address, value, data, status, created_at, updated_at)
           VALUES (?, 1, ?, '10', '0x', ?, ?, ?)`, [`${id}:1`, recipient, stepStatus, at, at]);
  execute(`INSERT INTO execution_trxn_reference (execution_id, trxn_id, step_index, user_id, session_id,
           execution_status, step_count, executed_steps, expires_at, created_at, updated_at)
           VALUES (?, ?, 1, ?, 'chat', ?, 1, 1, ?, ?, ?)`, [id, `${id}:1`, userId, executionStatus, at + 1000, at, at]);
  execute('INSERT INTO execution_ticket_snapshots (execution_id, snapshot_json) VALUES (?, ?)', [id, '{}']);
  execute(`INSERT INTO transaction_attempts (id, task_id, user_id, session_id, wallet_address, chain_id, attempt_number,
           correction_count, status, snapshot_json, simulation_id, policy_fingerprint, created_at, updated_at)
           VALUES (?, ?, ?, 'chat', ?, 1, 1, 0, 'executed', '{}', ?, 'fp', ?, ?)`, [`attempt-${id}`, `task-${id}`, userId, sender, id, at, at]);
  execute('INSERT INTO ticket_titles (ticket_id, user_id, title, created_at) VALUES (?, ?, ?, ?)', [id, userId, 'Send ETH', at]);
}

const count = (table: string, column: string, id: string) =>
  queryOne<{ n: number }>(`SELECT count(*) AS n FROM ${table} WHERE ${column} = ?`, [id])!.n;

test('deleting a finished transaction clears its rows and keeps placeholders', () => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'transaction-delete-')));
  const config = testConfig({ APP_DB_PATH: path.join(directory, 'app.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
  try {
    ticket('done', 'alice', 'succeeded', 'confirmed');
    ticket('live', 'alice', 'executing', 'submitted');
    ticket('bobs', 'bob', 'succeeded', 'confirmed');
    execute(`INSERT INTO reference_origins (user_id, session_id, reference, origin_json) VALUES ('alice', 'chat', '<Contact_1>', '{}')`);

    assert.equal(repository.deleteForUser('alice', 'bobs'), 'not_found');
    assert.equal(repository.deleteForUser('alice', 'missing'), 'not_found');
    assert.equal(repository.deleteForUser('alice', 'live'), 'active');
    assert.equal(count('simulation_results', 'id', 'live'), 1);

    assert.equal(repository.deleteForUser('alice', 'done'), 'deleted');
    assert.equal(count('simulation_results', 'id', 'done'), 0);
    assert.equal(count('execution_trxn_reference', 'execution_id', 'done'), 0);
    assert.equal(count('trxn_status', 'id', 'done:1'), 0);
    assert.equal(count('execution_ticket_snapshots', 'execution_id', 'done'), 0);
    assert.equal(count('transaction_attempts', 'simulation_id', 'done'), 0);
    assert.equal(count('ticket_titles', 'ticket_id', 'done'), 0);
    // Placeholder origins and other users' tickets stay.
    assert.equal(count('reference_origins', 'reference', '<Contact_1>'), 1);
    assert.equal(count('simulation_results', 'id', 'bobs'), 1);
    assert.equal(repository.listForUser({ userId: 'alice', limit: 10 }).some((t) => t.ticketId === 'done'), false);
  } finally {
    closeDatabase();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
