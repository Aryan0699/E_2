import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { closeDatabase, initDatabase, queryOne } from '../../../src/db/index.js';
import {
  createExecutionService,
  createInProcessExecutionEvents,
  toExecutionStatus,
  type ExecutionResponse,
  type TicketUpdate,
  type Verification,
  type VerifyInput,
  recordPreparedRun,
} from '../../../src/execution/index.js';
import { createOrchestrator } from '../../../src/orchestrator/index.js';
import {
  executionTicketStore,
} from '../../../src/repositories/execution-tickets/index.js';
import { StaticKeyProvider, testConfig, testLogger } from '../../helpers.js';
import { CONTEXT, Harness, SECRETS, UNRESOLVED } from '../orchestrator/fakes.js';

const TTL = 60_000;
const OTHER_USER = { ...CONTEXT, userId: 'someone-else' };
let clock = 1_700_000_000_000;

let dir: string;

before(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'execution-db-')));
  const config = testConfig({ APP_DB_PATH: path.join(dir, 'app.db') });
  initDatabase({ config, logger: testLogger(config), keyProvider: new StaticKeyProvider() });
});

after(() => {
  closeDatabase();
  fs.rmSync(dir, { recursive: true, force: true });
});

let hashCounter = 0;
/** A fresh, unused transaction hash. */
function hash(): `0x${string}` {
  hashCounter += 1;
  return `0x${hashCounter.toString(16).padStart(64, '0')}`;
}

/** Scripted chain: each hash gets the answers queued for it; unknown hashes are pending. */
class FakeVerifier {
  readonly calls: VerifyInput[] = [];
  readonly answers = new Map<string, Array<Verification | Error>>();
  nonce = 0;

  answer(txHash: string, ...answers: Array<Verification | Error>): void {
    this.answers.set(txHash, answers);
  }

  confirmed(txHash: `0x${string}`, overrides: Partial<{ txHash: `0x${string}`; nonce: number; tokenSpending: Record<string, string> }> = {}): Verification {
    this.nonce += 1;
    return { kind: 'confirmed', txHash, blockNumber: '101', nonce: this.nonce, ...overrides };
  }

  async verify(input: VerifyInput): Promise<Verification> {
    this.calls.push(input);
    const next = this.answers.get(input.txHash)?.shift();
    if (next instanceof Error) throw next;
    return next ?? { kind: 'pending' };
  }
}

let runCounter = 0;
async function setup() {
  runCounter += 1;
  const runId = `exec-run-${runCounter}`;
  const run = await createOrchestrator({ ...new Harness().dependencies(), newRunId: () => runId })
    .prepare(UNRESOLVED, CONTEXT);
  const ticket = recordPreparedRun({ run, raw: UNRESOLVED, context: CONTEXT, ttlMs: TTL, now: clock }).ticket!;
  const verifier = new FakeVerifier();
  const events = createInProcessExecutionEvents();
  const updates: TicketUpdate[] = [];
  events.subscribe(ticket.id, (update) => updates.push(update));
  const submitted: Array<{ ticketId: string; stepIndex: number }> = [];
  const service = createExecutionService({
    store: executionTicketStore,
    verifier,
    now: () => clock,
    logger: null,
    events,
    onStepSubmitted: (ref) => submitted.push(ref),
  });
  const id = ticket.id;
  /** What the client and the watcher do together: report the hash, then the chain is checked. */
  async function send(stepIndex: number, txHash: `0x${string}`) {
    const response = service.submitStep(id, { stepIndex, txHash }, CONTEXT);
    const verified = response.ok ? await service.verifyStep({ ticketId: id, stepIndex }) : undefined;
    return { response, verified };
  }
  return { ticket, verifier, service, id, intentHash: ticket.intentHash, updates, submitted, send };
}

function expectOk(response: ExecutionResponse) {
  assert.ok(response.ok, `expected ok, got ${response.ok ? '' : response.code}`);
  return response;
}

function expectCode(response: ExecutionResponse, code: string, retryable = false) {
  assert.equal(response.ok, false);
  if (response.ok) return;
  assert.equal(response.code, code);
  assert.equal(response.retryable, retryable);
}

// --- Happy path --------------------------------------------------------------------------------------------------

test('approve, then three steps: each is recorded at once and settled by verification', async () => {
  const { service, verifier, id, intentHash, send, submitted } = await setup();
  expectOk(service.approve(id, { intentHash }, CONTEXT));

  for (const stepIndex of [1, 2, 3]) {
    const txHash = hash();
    const tokenSpending = { '0x3333333333333333333333333333333333333333': String(80 * stepIndex) };
    verifier.answer(txHash, verifier.confirmed(txHash, { tokenSpending }));
    const { response, verified } = await send(stepIndex, txHash);
    const recorded = expectOk(response);
    assert.equal(recorded.ok && recorded.ticket.executedSteps, stepIndex - 1, 'submit does not wait for the chain');
    assert.equal(recorded.ok && recorded.steps.at(-1)?.status, 'submitted');
    assert.equal(verified?.outcome, 'settled');
    if (verified?.outcome !== 'settled') return;
    assert.equal(verified.ticket.executedSteps, stepIndex);
    assert.equal(verified.ticket.status, stepIndex === 3 ? 'succeeded' : 'executing');
    const stored = queryOne<{ token_spending_json: string }>('SELECT token_spending_json FROM trxn_status WHERE tx_hash = ?', [txHash]);
    assert.deepEqual(JSON.parse(stored!.token_spending_json), tokenSpending, 'receipt evidence is persisted with confirmation');
  }

  const final = expectOk(service.getTicket(id, CONTEXT));
  assert.deepEqual(final.ok && final.steps.map((step) => [step.stepIndex, step.status]), [[1, 'confirmed'], [2, 'confirmed'], [3, 'confirmed']]);
  assert.equal(verifier.calls[0]?.afterBlock, 100n, 'the simulated block bounds what counts');
  assert.deepEqual(submitted.map((ref) => ref.stepIndex), [1, 2, 3], 'the watcher is told about every step');
});

test('every change is published with the full current state', async () => {
  const { service, verifier, id, intentHash, send, updates } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  const txHash = hash();
  verifier.answer(txHash, verifier.confirmed(txHash));
  await send(1, txHash);
  assert.deepEqual(updates.map((update) => [update.ticket.status, update.ticket.executedSteps, update.steps.length]), [
    ['approved', 0, 0],
    ['executing', 0, 1],
    ['executing', 1, 1],
  ]);
  service.getTicket(id, CONTEXT);
  assert.equal(updates.length, 3, 'reads publish nothing');
});

// --- Ownership and approval --------------------------------------------------------------------------------------

test("another user's ticket looks like no ticket at all", async () => {
  const { service, id, intentHash } = await setup();
  expectCode(service.getTicket(id, OTHER_USER), 'ticket_not_found');
  expectCode(service.approve(id, { intentHash }, OTHER_USER), 'ticket_not_found');
  expectCode(service.reject(id, {}, OTHER_USER), 'ticket_not_found');
  expectCode(service.submitStep(id, { stepIndex: 1, txHash: hash() }, OTHER_USER), 'ticket_not_found');
  expectCode(service.getTicket('missing', CONTEXT), 'ticket_not_found');
  assert.equal(executionTicketStore.get(id, clock)?.status, 'awaiting_approval');
});

test('approval must name the exact intent hash; a repeat click is harmless', async () => {
  const { service, id, intentHash } = await setup();
  expectCode(service.approve(id, { intentHash: `0x${'ab'.repeat(32)}` }, CONTEXT), 'intent_hash_mismatch');
  expectCode(service.approve(id, { intentHash: 'not-a-hash' }, CONTEXT), 'invalid_input');
  assert.equal(executionTicketStore.get(id, clock)?.status, 'awaiting_approval');
  expectOk(service.approve(id, { intentHash: intentHash.toUpperCase().replace('0X', '0x') }, CONTEXT));
  expectOk(service.approve(id, { intentHash }, CONTEXT));
});

test('an expired ticket cannot be approved', async () => {
  const { service, id, intentHash } = await setup();
  clock += TTL;
  expectCode(service.approve(id, { intentHash }, CONTEXT), 'ticket_expired');
  clock += 1;
});

test('nothing can be submitted before approval', async () => {
  const { service, id, submitted } = await setup();
  expectCode(service.submitStep(id, { stepIndex: 1, txHash: hash() }, CONTEXT), 'invalid_state');
  assert.equal(submitted.length, 0);
});

// --- Submitting and verifying ------------------------------------------------------------------------------------

test('steps are submitted strictly in order', async () => {
  const { service, id, intentHash, submitted } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  expectCode(service.submitStep(id, { stepIndex: 2, txHash: hash() }, CONTEXT), 'step_out_of_order');
  expectCode(service.submitStep(id, { stepIndex: 0, txHash: hash() }, CONTEXT), 'step_out_of_order');
  expectCode(service.submitStep(id, { stepIndex: 1, txHash: '0x1234' }, CONTEXT), 'invalid_input');
  assert.equal(submitted.length, 0);
});

test('pending: verification waits; the same hash can be reported again, another hash cannot', async () => {
  const { service, verifier, id, intentHash, send } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  const txHash = hash();
  const first = await send(1, txHash);
  assert.deepEqual(first.verified, { outcome: 'waiting', code: 'tx_pending' });
  assert.equal(executionTicketStore.get(id, clock)?.status, 'executing', 'something may be on chain now');

  expectCode(service.submitStep(id, { stepIndex: 1, txHash: hash() }, CONTEXT), 'step_already_submitted');
  expectOk(service.submitStep(id, { stepIndex: 1, txHash }, CONTEXT));
  verifier.answer(txHash, verifier.confirmed(txHash));
  const second = await service.verifyStep({ ticketId: id, stepIndex: 1 });
  assert.equal(second.outcome === 'settled' && second.ticket.executedSteps, 1);
});

test('a hash already used by another ticket is refused', async () => {
  const a = await setup();
  const b = await setup();
  a.service.approve(a.id, { intentHash: a.intentHash }, CONTEXT);
  b.service.approve(b.id, { intentHash: b.intentHash }, CONTEXT);
  const txHash = hash();
  a.verifier.answer(txHash, a.verifier.confirmed(txHash));
  await a.send(1, txHash);
  expectCode(b.service.submitStep(b.id, { stepIndex: 1, txHash }, CONTEXT), 'tx_hash_reused');
});

test('a transaction that is not for this ticket frees the step and says so', async () => {
  const { service, verifier, id, intentHash, send, updates } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  const wrong = hash();
  verifier.answer(wrong, { kind: 'not_for_ticket', reason: 'wrong_sender' });
  const { verified } = await send(1, wrong);
  assert.equal(verified?.outcome, 'released');
  assert.deepEqual(updates.at(-1)?.notice, { stepIndex: 1, code: 'tx_not_for_ticket', txHash: wrong });
  assert.equal(updates.at(-1)?.steps.length, 0);
  const right = hash();
  verifier.answer(right, verifier.confirmed(right));
  assert.equal((await send(1, right)).verified?.outcome, 'settled');
});

test('step N must have a higher nonce than step N-1', async () => {
  const { service, verifier, id, intentHash, send } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  const one = hash();
  verifier.answer(one, verifier.confirmed(one, { nonce: 5 }));
  await send(1, one);
  const older = hash();
  verifier.answer(older, verifier.confirmed(older, { nonce: 4 }));
  assert.equal((await send(2, older)).verified?.outcome, 'released');
  assert.equal(executionTicketStore.get(id, clock)?.executedSteps, 1);
});

test('a replaced (sped-up) transaction is recorded under the hash that was mined', async () => {
  const { service, verifier, id, intentHash, send } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  const sent = hash();
  const replacement = hash();
  verifier.answer(sent, verifier.confirmed(replacement));
  await send(1, sent);
  assert.equal(executionTicketStore.listSteps(id)[0]?.txHash, replacement);
});

test('a reverted step fails the ticket and keeps the count of steps that landed', async () => {
  const { service, verifier, id, intentHash, send } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  const one = hash();
  verifier.answer(one, verifier.confirmed(one));
  await send(1, one);
  const two = hash();
  verifier.answer(two, { kind: 'reverted', txHash: two, blockNumber: '102', nonce: 99 });
  const { verified } = await send(2, two);
  assert.equal(verified?.outcome, 'settled');
  if (verified?.outcome !== 'settled') return;
  assert.equal(verified.ticket.status, 'failed');
  assert.equal(verified.ticket.reasonCode, 'tx_reverted');
  assert.equal(verified.ticket.executedSteps, 1);
  expectCode(service.submitStep(id, { stepIndex: 2, txHash: hash() }, CONTEXT), 'invalid_state');
});

test('a mined transaction that differs from the request fails the ticket with the field', async () => {
  const { service, verifier, id, intentHash, send } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  const txHash = hash();
  verifier.answer(txHash, { kind: 'mismatch', field: 'to', txHash, blockNumber: '101', nonce: 1 });
  const { verified } = await send(1, txHash);
  assert.equal(verified?.outcome === 'settled' && verified.ticket.reasonCode, 'tx_mismatch_to');
  assert.equal(executionTicketStore.listSteps(id)[0]?.status, 'mismatch');
});

test('a verifier that throws or cannot reach the chain leaves the step waiting', async () => {
  const { service, verifier, id, intentHash, send } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  const txHash = hash();
  verifier.answer(txHash, new Error('rpc down'), { kind: 'unavailable', reason: 'no_rpc_for_chain' });
  assert.deepEqual((await send(1, txHash)).verified, { outcome: 'waiting', code: 'verifier_unavailable' });
  assert.deepEqual(await service.verifyStep({ ticketId: id, stepIndex: 1 }), { outcome: 'waiting', code: 'verifier_unavailable' });
  assert.equal(executionTicketStore.listSteps(id)[0]?.status, 'submitted');
});

test('two verifications of the same step at once settle it once', async () => {
  const { service, verifier, id, intentHash } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  const txHash = hash();
  verifier.answer(txHash, verifier.confirmed(txHash), verifier.confirmed(txHash));
  service.submitStep(id, { stepIndex: 1, txHash }, CONTEXT);
  const results = await Promise.all([
    service.verifyStep({ ticketId: id, stepIndex: 1 }),
    service.verifyStep({ ticketId: id, stepIndex: 1 }),
  ]);
  assert.deepEqual(results.map((result) => result.outcome).sort(), ['settled', 'skipped']);
  assert.equal(executionTicketStore.get(id, clock)?.executedSteps, 1);
});

test('verifying a step that is not waiting does nothing', async () => {
  const { service, verifier, id, intentHash } = await setup();
  assert.deepEqual(await service.verifyStep({ ticketId: id, stepIndex: 1 }), { outcome: 'skipped' });
  assert.deepEqual(await service.verifyStep({ ticketId: 'missing', stepIndex: 1 }), { outcome: 'skipped' });
  service.approve(id, { intentHash }, CONTEXT);
  assert.deepEqual(await service.verifyStep({ ticketId: id, stepIndex: 1 }), { outcome: 'skipped' });
  assert.equal(verifier.calls.length, 0);
});

// --- Rejecting ---------------------------------------------------------------------------------------------------

test('the user can reject before approving, after approving, and between steps', async () => {
  const early = await setup();
  expectOk(early.service.reject(early.id, {}, CONTEXT));
  assert.equal(executionTicketStore.get(early.id, clock)?.reasonCode, 'user_rejected');

  const approved = await setup();
  approved.service.approve(approved.id, { intentHash: approved.intentHash }, CONTEXT);
  expectOk(approved.service.reject(approved.id, { reasonCode: 'wallet_rejected' }, CONTEXT));
  assert.equal(executionTicketStore.get(approved.id, clock)?.reasonCode, 'wallet_rejected');

  const between = await setup();
  between.service.approve(between.id, { intentHash: between.intentHash }, CONTEXT);
  const one = hash();
  between.verifier.answer(one, between.verifier.confirmed(one));
  await between.send(1, one);
  const rejected = expectOk(between.service.reject(between.id, { reasonCode: 'Free text 0xabc' }, CONTEXT));
  assert.equal(rejected.ok && rejected.ticket.executedSteps, 1, 'what landed stays recorded');
  assert.equal(rejected.ok && rejected.ticket.reasonCode, 'invalid_reason_code');
  expectCode(between.service.reject(between.id, {}, CONTEXT), 'invalid_state');
});

test('a ticket cannot be rejected while a sent transaction is still pending', async () => {
  const { service, id, intentHash } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  service.submitStep(id, { stepIndex: 1, txHash: hash() }, CONTEXT);
  expectCode(service.reject(id, {}, CONTEXT), 'step_pending');
});

// --- Model view --------------------------------------------------------------------------------------------------

test("the model's view of a ticket holds only status and counts", async () => {
  const { service, verifier, id, intentHash, send } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  const txHash = hash();
  verifier.answer(txHash, verifier.confirmed(txHash));
  const { verified } = await send(1, txHash);
  assert.ok(verified?.outcome === 'settled');
  const status = toExecutionStatus(verified.ticket);
  assert.deepEqual(status, { ticketId: id, status: 'executing', stepCount: 3, executedSteps: 1, reasonCode: null });
  const visible = JSON.stringify(status).toLowerCase();
  for (const secret of [...SECRETS, txHash, intentHash]) assert.ok(!visible.includes(secret.toLowerCase()));
});
