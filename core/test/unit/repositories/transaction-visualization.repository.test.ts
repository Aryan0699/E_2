import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { closeDatabase, execute, initDatabase } from '../../../src/db/index.js';
import { transactionVisualizationRepository as repository } from '../../../src/repositories/transaction-visualization.repository.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';

const sender = '0x1111111111111111111111111111111111111111';
const recipient = '0x2222222222222222222222222222222222222222';
const token = '0x3333333333333333333333333333333333333333';

test('flow and monthly totals use owned, confirmed steps and local calendar days', () => {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'transaction-visualization-')));
  const config = testConfig({ APP_DB_PATH: path.join(directory, 'app.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
  try {
    const calldata = `0xa9059cbb${'0'.repeat(24)}${recipient.slice(2)}${'0'.repeat(63)}5`;
    function ticket(id: string, userId: string, steps: { to: string; value: string; data: string; status: string; at: number; gas: string; kind: string }[]) {
      execute(`INSERT INTO simulation_results (id, user_id, session_id, request_id, status, intent_hash, raw_json, final_json, created_at)
               VALUES (?, ?, 'chat', ?, 'awaiting_signature', NULL, '{}', ?, ?)`,
        [id, userId, id, JSON.stringify({ handoff: { account: { type: 'eoa', address: sender },
          transactionRequests: steps.map((s) => ({ value: s.value, to: s.to, data: s.data })) },
          resolvedIntent: { steps: steps.map((s) => ({ kind: s.kind })) } }), steps[0]!.at]);
      steps.forEach((step, index) => {
        const stepId = `${id}:${index + 1}`;
        execute(`INSERT INTO trxn_status (id, chain_id, to_address, value, data, status, gas_fee, created_at, updated_at)
                 VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?)`,
          [stepId, step.to, step.value, step.data, step.status, step.gas, step.at, step.at]);
        execute(`INSERT INTO execution_trxn_reference (execution_id, trxn_id, step_index, user_id, session_id,
                 execution_status, step_count, executed_steps, expires_at, created_at, updated_at)
                 VALUES (?, ?, ?, ?, 'chat', 'executing', ?, 0, ?, ?, ?)`,
          [id, stepId, index + 1, userId, steps.length, step.at + 1000, step.at, step.at]);
      });
    }
    const first = Date.parse('2026-02-28T23:30:00Z');
    const second = Date.parse('2026-03-01T23:30:00Z');
    ticket('own', 'alice', [
      { to: recipient, value: '10', data: '0x', status: 'confirmed', at: first, gas: '2', kind: 'native_transfer' },
      { to: token, value: '0', data: calldata, status: 'confirmed', at: second, gas: '3', kind: 'erc20_transfer' },
    ]);
    ticket('reverted', 'alice', [{ to: recipient, value: '50', data: '0x', status: 'reverted', at: second, gas: '7', kind: 'native_transfer' }]);
    ticket('other', 'bob', [{ to: recipient, value: '100', data: '0x', status: 'confirmed', at: second, gas: '9', kind: 'native_transfer' }]);

    assert.equal(repository.flow('bob', 'own'), null);
    const flow = repository.flow('alice', 'own')!;
    assert.equal(flow.steps.length, 2);
    assert.equal(flow.steps[0]!.edges[0]!.kind, 'native_transfer');
    assert.deepEqual(flow.steps[1]!.edges[0], { stepIndex: 2, kind: 'token_transfer', from: sender,
      to: recipient, amount: '5', tokenAddress: token });
    const march = repository.month('alice', 2026, 3, 'Asia/Kolkata', 1);
    assert.equal(march.days.length, 31);
    assert.equal(march.days[0]!.count, 1);
    assert.equal(march.days[0]!.sentWei, '10');
    assert.equal(march.days[1]!.count, 1);
    assert.deepEqual(march.total, { count: 2, sentWei: '10', estimatedGasWei: '5' });
    assert.equal(repository.month('alice', 2026, 3, 'UTC', 1).total.count, 1);
  } finally {
    closeDatabase();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
