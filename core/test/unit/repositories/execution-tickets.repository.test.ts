import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { closeDatabase, getDb, initDatabase } from '../../../src/db/index.js';
import { APP_MIGRATIONS } from '../../../src/db/migrations/index.js';
import { canTransition, isTerminal } from '../../../src/domain/execution-ticket.js';
import { createOrchestrator, type OrchestratorRun } from '../../../src/orchestrator/index.js';
import {
  ExecutionTicketError,
  claimTicketStep,
  createExecutionTicket,
  executionTicketStore,
  getExecutionResult,
  getExecutionTicket,
  listExecutionResults,
  settleTicketStep,
  transitionExecutionTicket,
} from '../../../src/repositories/execution-tickets/index.js';
import { saveOrchestratorRun } from '../../../src/repositories/orchestrator-runs/index.js';
import { hashExecutionIntent } from '../../../src/simulator/index.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';
import { CONTEXT, Harness, RESOLVED, SECRET_ACCOUNT, UNRESOLVED } from '../orchestrator/fakes.js';

const TTL = 60_000;
const T0 = 1_700_000_000_000;

function recordAuthorizedHash(ticketId: string, stepIndex: number, txHash: string) {
  const attemptId = `test-attempt-${stepIndex}`;
  assert.equal(executionTicketStore.claimForBroadcast({ ticketId, stepIndex, attemptId, now: T0 + 3 }), 'claimed');
  assert.equal(executionTicketStore.authorizeWallet(ticketId, stepIndex, attemptId), true);
  return claimTicketStep({ ticketId, stepIndex, txHash, attemptId, now: T0 + 3 });
}

let dir: string;

before(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tickets-db-')));
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
});

after(() => {
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

let counter = 0;
/** A prepare() run, stored in orchestrator_runs like the real flow does (unless `save` is false). */
async function prepared(
  setup: (harness: Harness) => void = () => undefined,
  { save = true }: { save?: boolean } = {},
): Promise<OrchestratorRun> {
  const harness = new Harness();
  setup(harness);
  counter += 1;
  const runId = `ticket-run-${counter}`;
  const run = await createOrchestrator({ ...harness.dependencies(), newRunId: () => runId }).prepare(UNRESOLVED, CONTEXT);
  if (save) saveOrchestratorRun({ run, raw: UNRESOLVED, context: CONTEXT, now: T0 });
  return run;
}

async function newTicket() {
  return createExecutionTicket({ run: await prepared(), context: CONTEXT, ttlMs: TTL, now: T0 });
}

test('an awaiting_signature run becomes a ticket in awaiting_approval, keyed by the result ticketId', async () => {
  const run = await prepared();
  const ticket = createExecutionTicket({ run, context: CONTEXT, ttlMs: TTL, now: T0 });

  assert.equal(run.result.status, 'awaiting_signature');
  assert.equal(ticket.id, run.result.status === 'awaiting_signature' ? run.result.ticketId : undefined);
  assert.equal(ticket.status, 'awaiting_approval');
  assert.equal(ticket.userId, CONTEXT.userId);
  assert.equal(ticket.sessionId, CONTEXT.sessionId);
  assert.equal(ticket.intentHash, hashExecutionIntent(RESOLVED));
  assert.deepEqual(ticket.account, { type: 'eoa', address: SECRET_ACCOUNT });
  assert.equal(ticket.stepCount, 3);
  assert.equal(ticket.executedSteps, 0);
  assert.equal(ticket.reasonCode, null);
  assert.equal(ticket.expiresAt, T0 + TTL);
  assert.deepEqual(ticket.transactionRequests, run.hostOnly.handoff?.transactionRequests);
  assert.ok(ticket.simulation, 'the simulation summary is kept for the review screen');
  assert.deepEqual(ticket.simulation, JSON.parse(JSON.stringify(run.hostOnly.simulation)));
  assert.equal(ticket.simulation.steps.length, 3);
  assert.deepEqual(getExecutionTicket(ticket.id, T0), ticket);
});

test('only an awaiting_signature run can become a ticket, and only once', async () => {
  const denied = await prepared((h) => { h.post = () => ({ allowed: false, reasonCode: 'limit' }); });
  assert.throws(
    () => createExecutionTicket({ run: denied, context: CONTEXT, ttlMs: TTL }),
    (error: unknown) => error instanceof ExecutionTicketError && error.code === 'not_awaiting_signature',
  );
  const run = await prepared();
  createExecutionTicket({ run, context: CONTEXT, ttlMs: TTL, now: T0 });
  assert.throws(() => createExecutionTicket({ run, context: CONTEXT, ttlMs: TTL, now: T0 }), 'duplicate id refused');
  const another = await prepared();
  assert.throws(() => createExecutionTicket({ run: another, context: CONTEXT, ttlMs: 0 }), RangeError);
});

test('a ticket needs its stored run: it reads requests, plan and simulation from final_json, keeping no copy', async () => {
  const unsaved = await prepared(undefined, { save: false });
  assert.throws(
    () => createExecutionTicket({ run: unsaved, context: CONTEXT, ttlMs: TTL, now: T0 }),
    (error: unknown) => error instanceof ExecutionTicketError && error.code === 'run_not_saved',
  );
  assert.equal(getExecutionTicket(unsaved.hostOnly.runId, T0), undefined, 'nothing stored');

  const run = await prepared();
  const ticket = createExecutionTicket({ run, context: CONTEXT, ttlMs: TTL, now: T0 });
  const db = getDb();
  const columns = (db.prepare(`PRAGMA table_info(execution_tickets)`).all() as Array<{ name: string }>).map((c) => c.name);
  assert.deepEqual(columns.filter((name) => name.endsWith('_json')), [], 'no JSON column on execution_tickets');
  assert.deepEqual(ticket.transactionRequests, run.hostOnly.handoff?.transactionRequests);
});

test('the happy path: approve, execute step by step, succeed', async () => {
  const { id } = await newTicket();
  const approved = transitionExecutionTicket(id, { from: 'awaiting_approval', to: 'approved', now: T0 + 1 });
  assert.equal(approved?.status, 'approved');
  let ticket = transitionExecutionTicket(id, { from: 'approved', to: 'executing', now: T0 + 2 });
  for (const executedSteps of [1, 2]) {
    ticket = transitionExecutionTicket(id, { from: 'executing', to: 'executing', executedSteps, now: T0 + 3 });
    assert.equal(ticket?.executedSteps, executedSteps);
  }
  ticket = transitionExecutionTicket(id, { from: 'executing', to: 'succeeded', executedSteps: 3, now: T0 + 4 });
  assert.equal(ticket?.status, 'succeeded');
  assert.equal(ticket?.executedSteps, 3);
  assert.equal(ticket?.updatedAt, T0 + 4);
});

test('compare-and-set: a move from a status the ticket has left does nothing', async () => {
  const { id } = await newTicket();
  assert.ok(transitionExecutionTicket(id, { from: 'awaiting_approval', to: 'approved', now: T0 }));
  assert.equal(transitionExecutionTicket(id, { from: 'awaiting_approval', to: 'rejected', now: T0 }), undefined);
  assert.equal(getExecutionTicket(id, T0)?.status, 'approved');
  assert.equal(transitionExecutionTicket('no-such-ticket', { from: 'approved', to: 'executing' }), undefined);
});

test('the state machine refuses skipped and backward moves, and terminal states are final', async () => {
  const { id } = await newTicket();
  const invalid = (error: unknown) => error instanceof ExecutionTicketError && error.code === 'invalid_transition';
  assert.throws(() => transitionExecutionTicket(id, { from: 'awaiting_approval', to: 'executing' }), invalid);
  assert.throws(() => transitionExecutionTicket(id, { from: 'awaiting_approval', to: 'succeeded' }), invalid);
  assert.throws(() => transitionExecutionTicket(id, { from: 'succeeded', to: 'executing' }), invalid);
  for (const status of ['succeeded', 'failed', 'rejected', 'expired'] as const) {
    assert.ok(isTerminal(status), status);
    assert.ok(!canTransition(status, 'approved'), status);
  }
});

test('executedSteps never goes backwards or past the step count', async () => {
  const { id } = await newTicket();
  transitionExecutionTicket(id, { from: 'awaiting_approval', to: 'approved', now: T0 });
  transitionExecutionTicket(id, { from: 'approved', to: 'executing', executedSteps: 2, now: T0 });
  assert.throws(() => transitionExecutionTicket(id, { from: 'executing', to: 'executing', executedSteps: 1, now: T0 }));
  assert.throws(() => transitionExecutionTicket(id, { from: 'executing', to: 'succeeded', executedSteps: 4, now: T0 }));
  assert.equal(getExecutionTicket(id, T0)?.executedSteps, 2);
});

test('a ticket that has not started sending expires on read; it cannot then be approved', async () => {
  const { id } = await newTicket();
  assert.equal(getExecutionTicket(id, T0 + TTL - 1)?.status, 'awaiting_approval');
  assert.throws(
    () => transitionExecutionTicket(id, { from: 'awaiting_approval', to: 'approved', now: T0 + TTL }),
    ExecutionTicketError,
  );
  const expired = getExecutionTicket(id, T0 + TTL);
  assert.equal(expired?.status, 'expired');
  assert.equal(expired?.reasonCode, 'ticket_expired');
});

test('an approved ticket does not expire: the wallet may already be sending', async () => {
  const { id } = await newTicket();
  transitionExecutionTicket(id, { from: 'awaiting_approval', to: 'approved', now: T0 });
  assert.equal(getExecutionTicket(id, T0 + TTL * 10)?.status, 'approved');
  const started = transitionExecutionTicket(id, { from: 'approved', to: 'executing', now: T0 + TTL * 10 });
  assert.equal(started?.status, 'executing');
});

test('a ticket that is executing never expires: sent transactions must still be verified', async () => {
  const { id } = await newTicket();
  transitionExecutionTicket(id, { from: 'awaiting_approval', to: 'approved', now: T0 });
  transitionExecutionTicket(id, { from: 'approved', to: 'executing', now: T0 });
  assert.equal(getExecutionTicket(id, T0 + TTL * 10)?.status, 'executing');
  const done = transitionExecutionTicket(id, { from: 'executing', to: 'succeeded', executedSteps: 3, now: T0 + TTL * 10 });
  assert.equal(done?.status, 'succeeded');
});

test('reason codes are stored as stable codes only', async () => {
  const { id } = await newTicket();
  const rejected = transitionExecutionTicket(id, {
    from: 'awaiting_approval',
    to: 'rejected',
    reasonCode: 'User said no to 0xabc',
    now: T0,
  });
  assert.equal(rejected?.reasonCode, 'invalid_reason_code');
});

test('the ticket keeps the simulation summary', async () => {
  const run = await prepared();
  const ticket = createExecutionTicket({ run, context: CONTEXT, ttlMs: TTL, now: T0 });
  assert.deepEqual(ticket.simulation, run.hostOnly.simulation);
});

test('a finished execution stores one result row: ticket id, final status, result JSON with every step', async () => {
  const { id } = await newTicket();
  transitionExecutionTicket(id, { from: 'awaiting_approval', to: 'approved', now: T0 + 1 });
  transitionExecutionTicket(id, { from: 'approved', to: 'executing', now: T0 + 2 });
  for (const stepIndex of [1, 2, 3]) {
    const txHash = `0x${String(stepIndex).repeat(64)}`;
    assert.equal(recordAuthorizedHash(id, stepIndex, txHash), 'claimed');
    settleTicketStep({ ticketId: id, stepIndex, status: 'confirmed', txHash, blockNumber: `${100 + stepIndex}`, nonce: stepIndex, now: T0 + 4 });
    assert.equal(getExecutionResult(id), undefined, 'no result while still running');
    transitionExecutionTicket(id, {
      from: 'executing', to: stepIndex === 3 ? 'succeeded' : 'executing', executedSteps: stepIndex, now: T0 + 5,
    });
  }

  const stored = getExecutionResult(id);
  assert.ok(stored);
  assert.equal(stored.ticketId, id);
  assert.equal(stored.status, 'succeeded');
  assert.equal(stored.createdAt, T0 + 5);
  assert.equal(stored.result.status, 'succeeded');
  assert.equal(stored.result.executedSteps, 3);
  assert.equal(stored.result.reasonCode, null);
  assert.equal(stored.result.finishedAt, T0 + 5);
  assert.deepEqual(stored.result.steps.map((step) => [step.stepIndex, step.status, step.blockNumber]),
    [[1, 'confirmed', '101'], [2, 'confirmed', '102'], [3, 'confirmed', '103']]);
  assert.deepEqual(stored.result.account, { type: 'eoa', address: SECRET_ACCOUNT });
});

test('every final state stores its result: rejected, failed, and expired on read', async () => {
  const rejected = await newTicket();
  transitionExecutionTicket(rejected.id, { from: 'awaiting_approval', to: 'rejected', reasonCode: 'user_rejected', now: T0 + 1 });
  assert.equal(getExecutionResult(rejected.id)?.status, 'rejected');
  assert.equal(getExecutionResult(rejected.id)?.result.reasonCode, 'user_rejected');
  assert.deepEqual(getExecutionResult(rejected.id)?.result.steps, []);

  const failed = await newTicket();
  transitionExecutionTicket(failed.id, { from: 'awaiting_approval', to: 'approved', now: T0 + 1 });
  transitionExecutionTicket(failed.id, { from: 'approved', to: 'executing', now: T0 + 2 });
  const txHash = `0x${'f'.repeat(64)}`;
  assert.equal(recordAuthorizedHash(failed.id, 1, txHash), 'claimed');
  settleTicketStep({ ticketId: failed.id, stepIndex: 1, status: 'reverted', txHash, blockNumber: '7', nonce: 0, reasonCode: 'tx_reverted', now: T0 + 4 });
  transitionExecutionTicket(failed.id, { from: 'executing', to: 'failed', reasonCode: 'tx_reverted', now: T0 + 5 });
  const failedResult = getExecutionResult(failed.id);
  assert.equal(failedResult?.status, 'failed');
  assert.deepEqual(failedResult?.result.steps.map((step) => [step.stepIndex, step.status, step.reasonCode]), [[1, 'reverted', 'tx_reverted']]);

  const expired = await newTicket();
  assert.equal(getExecutionTicket(expired.id, T0 + TTL + 1)?.status, 'expired');
  assert.equal(getExecutionResult(expired.id)?.status, 'expired');
  assert.equal(getExecutionResult(expired.id)?.result.reasonCode, 'ticket_expired');

  const ids = listExecutionResults({ limit: 500 }).map((record) => record.ticketId);
  for (const id of [rejected.id, failed.id, expired.id]) assert.ok(ids.includes(id));
  assert.ok(listExecutionResults({ status: 'failed', limit: 500 }).every((record) => record.status === 'failed'));
});

test('a running or waiting execution has no result row', async () => {
  const { id } = await newTicket();
  assert.equal(getExecutionResult(id), undefined);
  transitionExecutionTicket(id, { from: 'awaiting_approval', to: 'approved', now: T0 + 1 });
  assert.equal(getExecutionResult(id), undefined);
});

test('migration 33 preserves legacy claims as signing without an attempt ID', async () => {
  closeDatabase();
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'legacy-v32.db') });
  const options = { config, logger: testLogger(config), keyProvider: new StaticKeyProvider() };
  const legacy = initDatabase({ ...options, migrations: APP_MIGRATIONS.filter(({ version }) => version <= 32) });
  const { id } = await newTicket();
  legacy.prepare(`
    UPDATE trxn_status SET status = 'claiming'
      WHERE id = (SELECT trxn_id FROM execution_trxn_reference WHERE execution_id = ? AND step_index = 1)
  `).run(id);
  closeDatabase();
  const upgraded = initDatabase(options);
  const [step] = executionTicketStore.listSteps(id);
  assert.equal(step?.status, 'signing');
  assert.equal(step?.attemptId, null);
  assert.equal(executionTicketStore.claimForBroadcast({ ticketId: id, stepIndex: 1, attemptId: 'new' }), 'step_taken');
  assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(), []);
});
