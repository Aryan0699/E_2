import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { closeDatabase, execute, initDatabase } from '../../../src/db/index.js';
import { transactionSpendingRepository } from '../../../src/repositories/transaction-spending.repository.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';
import { encodeFunctionData, parseAbi } from 'viem';

const walletA = '0x1111111111111111111111111111111111111111';
const walletB = '0x2222222222222222222222222222222222222222';
const token = '0x3333333333333333333333333333333333333333';
const now = 1_800_000_000_000;

test('confirmed spending is scoped and uses receipt evidence rather than input ceilings', (t) => {
  const errors = t.mock.method(console, 'error', () => {});
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'policy-spending-')));
  const config = testConfig({ APP_DB_PATH: path.join(directory, 'app.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
  try {
    function row(id: string, userId: string, wallet: string, amount: string, status: string, time: number, to = walletB, data: string | null = '0x') {
      execute(`INSERT INTO simulation_results (id, user_id, session_id, request_id, status, intent_hash, raw_json, final_json, created_at)
               VALUES (?, ?, 's', ?, 'awaiting_signature', NULL, '{}', ?, ?)`,
      [id, userId, id, JSON.stringify({ handoff: { account: { address: wallet } } }), time]);
      execute(`INSERT INTO trxn_status (id, chain_id, to_address, value, data, status, created_at, updated_at)
               VALUES (?, 1, ?, ?, ?, ?, ?, ?)`, [id, to, amount, data, status, time, time]);
      execute(`INSERT INTO execution_trxn_reference (execution_id, trxn_id, step_index, user_id, session_id,
               execution_status, step_count, executed_steps, expires_at, created_at, updated_at)
               VALUES (?, ?, 1, ?, 's', 'succeeded', 1, 1, ?, ?, ?)`,
      [id, id, userId, time + 1000, time, time]);
    }
    row('a', 'alice', walletA, '10', 'confirmed', now - 1000);
    row('b', 'alice', walletB, '20', 'confirmed', now - 1000);
    row('c', 'bob', walletA, '30', 'confirmed', now - 1000);
    row('d', 'alice', walletA, '40', 'reverted', now - 1000);
    row('e', 'alice', walletA, '50', 'confirmed', now - 90_000_000);
    const calldata = `0xa9059cbb${'0'.repeat(24)}${walletB.slice(2)}${'0'.repeat(63)}5`;
    row('f', 'alice', walletA, '0', 'confirmed', now - 1000, token, calldata);
    row('g', 'alice', walletA, '0', 'confirmed', now - 1000, walletA, null);
    execute('UPDATE simulation_results SET final_json = ? WHERE id = ?', [JSON.stringify({
      handoff: { account: { address: walletA }, transactionRequests: [{ to: walletB, value: '7', data: '0x' }] },
    }), 'g']);

    const window = { userId: 'alice', chainId: 1, fromNs: BigInt(now - 86_400_000) * 1_000_000n, toNs: BigInt(now) * 1_000_000n };
    assert.equal(transactionSpendingRepository.sumSince({ ...window, walletAddress: walletA, asset: 'native' }), 17n);
    assert.equal(transactionSpendingRepository.sumAcrossWalletsSince({ ...window, asset: 'native' }), 37n);
    assert.equal(transactionSpendingRepository.sumSince({ ...window, walletAddress: walletA, asset: token }), 5n);

    // First proposed step was dropped: executed step 1 corresponds to original step 2.
    const call = { function_name: 'spend', input_types: ['address', 'uint256'], parameter_tags: ['asset_address', 'maximum_amount_transferred'] };
    const data = encodeFunctionData({ abi: parseAbi(['function spend(address,uint256)']), functionName: 'spend', args: [token, 100n] });
    row('tagged', 'alice', walletA, '2', 'confirmed', now - 1000, walletB, data);
    execute('UPDATE simulation_results SET final_json = ? WHERE id = ?', [JSON.stringify({
      resolvedIntent: { steps: [
        { kind: 'contract_call', to: walletB, value: '0', data: '0x' },
        { kind: 'contract_call', to: walletB, value: '2', data, call },
      ] },
      handoff: { account: { address: walletA }, plan: { keptSteps: [2] } },
    }), 'tagged']);
    // Old arbitrary calls cannot recover actual spending from a declared maximum.
    assert.equal(transactionSpendingRepository.sumSince({ ...window, walletAddress: walletA, asset: token }), 5n);
    assert.ok(errors.mock.calls.some((c) => String(c.arguments[0]).includes('receipt_token_evidence_unavailable')));
    execute('UPDATE trxn_status SET token_spending_json = ? WHERE id = ?', [JSON.stringify({ [token]: '80' }), 'tagged']);
    assert.equal(transactionSpendingRepository.sumSince({ ...window, walletAddress: walletA, asset: token }), 85n);
    assert.equal(transactionSpendingRepository.sumAcrossWalletsSince({ ...window, asset: token }), 85n);
    assert.equal(transactionSpendingRepository.sumSince({ ...window, walletAddress: walletB, asset: token }), 0n);
    assert.equal(transactionSpendingRepository.sumSince({ ...window, walletAddress: walletA, chainId: 2, asset: token }), 0n);
    assert.equal(transactionSpendingRepository.sumSince({ ...window, walletAddress: walletA, asset: 'native' }), 19n);
    // An observed zero is distinct from missing evidence and never falls back to the ceiling.
    execute('UPDATE trxn_status SET token_spending_json = ? WHERE id = ?', [JSON.stringify({ [token]: '0' }), 'tagged']);
    assert.equal(transactionSpendingRepository.sumSince({ ...window, walletAddress: walletA, asset: token }), 5n);
    // Also prevent the old direct-transfer shortcut from treating a tagged ceiling as spending.
    execute('UPDATE simulation_results SET final_json = ? WHERE id = ?', [JSON.stringify({
      resolvedIntent: { steps: [{ kind: 'contract_call', to: token, value: '0', data: calldata,
        call: { function_name: 'transfer', input_types: ['address', 'uint256'], parameter_tags: ['recipient_address', 'maximum_amount_transferred'] } }] },
      handoff: { account: { address: walletA } },
    }), 'f']);
    assert.equal(transactionSpendingRepository.sumSince({ ...window, walletAddress: walletA, asset: token }), 0n);
    // Receipt evidence, even for direct transfer calls, wins over calldata.
    execute('UPDATE trxn_status SET token_spending_json = ? WHERE id = ?', [JSON.stringify({ [token]: '3' }), 'f']);
    assert.equal(transactionSpendingRepository.sumSince({ ...window, walletAddress: walletA, asset: token }), 3n);
  } finally {
    closeDatabase();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
