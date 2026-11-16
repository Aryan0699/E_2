import assert from 'node:assert/strict';
import path from 'node:path';
import { after, before, test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';

import { closeDatabase, initDatabase, queryOne } from '../../../src/db/index.js';
import { createOrchestrator } from '../../../src/orchestrator/index.js';
import {
  RunJsonError,
  fromJsonString,
  getOrchestratorRun,
  listOrchestratorRunsForUser,
  saveOrchestratorRun,
  toJsonString,
} from '../../../src/repositories/orchestrator-runs/index.js';
import {
  SimulatorError,
  hashExecutionIntent,
  parseExecutionIntent,
  parseSimulationReport,
} from '../../../src/simulator/index.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';
import { CONTEXT, Harness, RESOLVED, SECRET_ERROR, UNRESOLVED } from '../orchestrator/fakes.js';

let dir: string;

before(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'runs-db-')));
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
});

after(() => {
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

let counter = 0;
async function runOnce(setup: (harness: Harness) => void = () => undefined) {
  const harness = new Harness();
  setup(harness);
  counter += 1;
  const runId = `run-${counter}`;
  const run = await createOrchestrator({ ...harness.dependencies(), newRunId: () => runId }).run(UNRESOLVED, CONTEXT);
  return run;
}

// --- string ⇄ JSON ----------------------------------------------------------------------------------------------

test('toJsonString and fromJsonString round-trip plain JSON', () => {
  const value = { a: 1, b: ['x', null, true], c: { d: '0.1' } };
  assert.deepEqual(fromJsonString(toJsonString(value)), value);
});

test('toJsonString stores bigint as a decimal string and drops undefined', () => {
  assert.equal(toJsonString({ amount: 10n ** 30n, gone: undefined }), '{"amount":"1000000000000000000000000000000"}');
  assert.equal(toJsonString(undefined), 'null');
});

test('toJsonString keeps only name, code and stage of an error, never its message or cause', () => {
  const error = new SimulatorError('RPC_UNAVAILABLE', 'rpc', SECRET_ERROR, { cause: new Error(SECRET_ERROR) });
  const text = toJsonString({ error, plain: new Error(SECRET_ERROR) });
  assert.deepEqual(fromJsonString(text), {
    error: { name: 'SimulatorError', code: 'RPC_UNAVAILABLE', stage: 'rpc' },
    plain: { name: 'Error' },
  });
  assert.ok(!text.includes('SECRET'));
});

test('bad input fails with RunJsonError', () => {
  const cyclic: Record<string, unknown> = {};
  cyclic['self'] = cyclic;
  assert.throws(() => toJsonString(cyclic), RunJsonError);
  assert.throws(() => toJsonString('x'.repeat(1_000_001)), RunJsonError);
  assert.throws(() => fromJsonString('{not json'), RunJsonError);
});

// --- orchestrator_runs ------------------------------------------------------------------------------------------

test('a successful run is stored with its raw, final and LLM-facing JSON', async () => {
  const run = await runOnce();
  const id = saveOrchestratorRun({ run, raw: UNRESOLVED, context: CONTEXT, now: 1_000 });

  const stored = getOrchestratorRun(id);
  assert.ok(stored);
  assert.equal(stored.id, run.hostOnly.runId);
  assert.equal(stored.userId, CONTEXT.userId);
  assert.equal(stored.sessionId, CONTEXT.sessionId);
  assert.equal(stored.requestId, 'req-1');
  assert.equal(stored.status, 'execution_succeeded');
  assert.equal(stored.intentHash, hashExecutionIntent(RESOLVED));
  assert.equal(stored.createdAt, 1_000);
  assert.deepEqual(stored.raw, UNRESOLVED, 'raw JSON is the intent exactly as received');
  assert.deepEqual(stored.result, run.result);
  assert.deepEqual(stored.final.resolvedIntent, RESOLVED, 'final JSON holds the resolved intent');
  assert.equal(stored.final.steps.length, 3);
  assert.equal(stored.final.steps[2]?.report?.intentHash, hashExecutionIntent(RESOLVED));
  assert.equal(stored.final.approval?.approved, true);
  assert.deepEqual(stored.final.wallet, { ok: true, executedSteps: 3 });
  assert.deepEqual(stored.intent, RESOLVED, 'intent_json is the resolved request in ExecutionIntent format');
  assert.doesNotThrow(() => parseExecutionIntent(stored.intent));
  assert.deepEqual(stored.report, run.hostOnly.steps[2]?.report, 'report_json is the final simulation report');
  assert.doesNotThrow(() => parseSimulationReport(stored.report));
  assert.equal(stored.report?.intentHash, hashExecutionIntent(RESOLVED), 'the final report covers the whole intent');
  assert.equal(stored.report?.steps.length, 3);
  assert.equal(stored.final.simulation?.steps.length, 3, 'the per-step summary stays in final_json');
});

test('a denied run is stored without an intent hash, and its error without a message', async () => {
  const run = await runOnce((h) => {
    h.runStep = () => {
      throw new SimulatorError('SIMULATION_TIMEOUT', 'execution', SECRET_ERROR);
    };
  });
  const id = saveOrchestratorRun({ run, raw: UNRESOLVED, context: CONTEXT });

  const stored = getOrchestratorRun(id);
  assert.equal(stored?.status, 'simulation_failed');
  assert.equal(stored?.intentHash, null);
  assert.equal(stored?.report, null, 'nothing simulated, no report');
  assert.deepEqual(stored?.intent, RESOLVED, 'the resolved request is still stored');
  assert.deepEqual(stored?.final.error, { name: 'SimulatorError', code: 'SIMULATION_TIMEOUT', stage: 'execution' });
  const row = queryOne<{ final_json: string }>('SELECT final_json FROM orchestrator_runs WHERE id = ?', [id]);
  assert.ok(!row?.final_json.includes('SECRET'));
});

test('a run is written once; the same id cannot be saved twice', async () => {
  const run = await runOnce();
  saveOrchestratorRun({ run, raw: UNRESOLVED, context: CONTEXT });
  assert.throws(() => saveOrchestratorRun({ run, raw: UNRESOLVED, context: CONTEXT }));
});

test('a run stopped at step 2 stores the report for steps 1..2 as its final report', async () => {
  const run = await runOnce((h) => {
    h.post = (input) => (input.stepIndex === 2 ? { allowed: false, reasonCode: 'limit' } : { allowed: true });
  });
  const stored = getOrchestratorRun(saveOrchestratorRun({ run, raw: UNRESOLVED, context: CONTEXT }));
  assert.equal(stored?.status, 'post_policy_denied');
  assert.equal(stored?.report?.steps.length, 2);
});

test('a run whose resolver failed stores neither intent nor report', async () => {
  const run = await runOnce((h) => {
    h.resolve = () => {
      throw new Error('resolver down');
    };
  });
  const stored = getOrchestratorRun(saveOrchestratorRun({ run, raw: UNRESOLVED, context: CONTEXT }));
  assert.equal(stored?.intent, null);
  assert.equal(stored?.report, null);
  assert.deepEqual(stored?.raw, UNRESOLVED, 'the request as received is always stored');
});

test('runs are listed per user, newest first', async () => {
  const other = { ...CONTEXT, userId: 'user-2' };
  const first = await runOnce();
  const second = await runOnce();
  const theirs = await runOnce();
  saveOrchestratorRun({ run: first, raw: UNRESOLVED, context: other, now: 10 });
  saveOrchestratorRun({ run: second, raw: UNRESOLVED, context: other, now: 20 });
  saveOrchestratorRun({ run: theirs, raw: UNRESOLVED, context: { ...CONTEXT, userId: 'user-3' }, now: 30 });

  assert.deepEqual(listOrchestratorRunsForUser('user-2').map((run) => run.id), [second.hostOnly.runId, first.hostOnly.runId]);
  assert.deepEqual(listOrchestratorRunsForUser('user-2', 1).map((run) => run.id), [second.hostOnly.runId]);
  assert.deepEqual(listOrchestratorRunsForUser('nobody'), []);
});

test('the database rejects JSON columns that are not valid JSON', () => {
  assert.throws(() => queryOne(
    `INSERT INTO orchestrator_runs (id, user_id, session_id, request_id, status, intent_hash, raw_json, final_json,
       result_json, created_at) VALUES ('bad', 'u', 's', 'r', 'x', NULL, '{not json', '{}', '{}', 0) RETURNING id`,
  ));
});

test('getOrchestratorRun returns undefined for an unknown id', () => {
  assert.equal(getOrchestratorRun('missing'), undefined);
});
