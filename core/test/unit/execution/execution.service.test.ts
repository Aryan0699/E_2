import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import { closeDatabase, initDatabase } from '../../../src/db/index.js';
import {
  createExecutionService,
  toExecutionStatus,
  type ExecutionResponse,
  type Verification,
  type VerifyInput,
} from '../../../src/execution/index.js';
import { createOrchestrator } from '../../../src/orchestrator/index.js';
import {
  createExecutionTicket,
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

/** Scripted chain: each hash gets the answer queued for it; unknown hashes are pending. */
class FakeVerifier {
  readonly calls: VerifyInput[] = [];
  readonly answers = new Map<string, Array<Verification | Error>>();
  nonce = 0;

  answer(txHash: string, ...answers: Array<Verification | Error>): void {
    this.answers.set(txHash, answers);
  }

  confirmed(txHash: `0x${string}`, overrides: Partial<{ txHash: `0x${string}`; nonce: number }> = {}): Verification {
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
  const ticket = createExecutionTicket({ run, context: CONTEXT, ttlMs: TTL, now: clock });
  const verifier = new FakeVerifier();
  const service = createExecutionService({ store: executionTicketStore, verifier, now: () => clock, logger: null });
  return { ticket, verifier, service, id: ticket.id, intentHash: ticket.intentHash };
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

test('approve, then three confirmed steps in order: the ticket succeeds', async () => {
  const { service, verifier, id, intentHash } = await setup();
  expectOk(service.approve(id, { intentHash }, CONTEXT));

  for (const stepIndex of [1, 2, 3]) {
    const txHash = hash();
    verifier.answer(txHash, verifier.confirmed(txHash));
    const response = expectOk(await service.submitStep(id, { stepIndex, txHash }, CONTEXT));
    if (!response.ok) return;
    assert.equal(response.ticket.executedSteps, stepIndex);
    assert.equal(response.ticket.status, stepIndex === 3 ? 'succeeded' : 'executing');
  }

  const final = expectOk(service.getTicket(id, CONTEXT));
  if (!final.ok) return;
  assert.deepEqual(final.steps.map((step) => [step.stepIndex, step.status]), [[1, 'confirmed'], [2, 'confirmed'], [3, 'confirmed']]);
  assert.equal(verifier.calls.length, 3);
  assert.equal(verifier.calls[0]?.afterBlock, 100n, 'the simulated block bounds what counts');
  assert.deepEqual(verifier.calls.map((call) => call.request.stepIndex), [1, 2, 3]);
});

// --- Ownership and approval --------------------------------------------------------------------------------------

test("another user's ticket looks like no ticket at all", async () => {
  const { service, id, intentHash } = await setup();
  expectCode(service.getTicket(id, OTHER_USER), 'ticket_not_found');
  expectCode(service.approve(id, { intentHash }, OTHER_USER), 'ticket_not_found');
  expectCode(service.reject(id, {}, OTHER_USER), 'ticket_not_found');
  expectCode(await service.submitStep(id, { stepIndex: 1, txHash: hash() }, OTHER_USER), 'ticket_not_found');
  expectCode(service.getTicket('missing', CONTEXT), 'ticket_not_found');
  assert.equal(expectOk(service.getTicket(id, CONTEXT)).ok && executionTicketStore.get(id, clock)?.status, 'awaiting_approval');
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
  const { service, verifier, id } = await setup();
  expectCode(await service.submitStep(id, { stepIndex: 1, txHash: hash() }, CONTEXT), 'invalid_state');
  assert.equal(verifier.calls.length, 0);
});

// --- Submitting steps --------------------------------------------------------------------------------------------

test('steps are submitted strictly in order', async () => {
  const { service, verifier, id, intentHash } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  expectCode(await service.submitStep(id, { stepIndex: 2, txHash: hash() }, CONTEXT), 'step_out_of_order');
  expectCode(await service.submitStep(id, { stepIndex: 0, txHash: hash() }, CONTEXT), 'step_out_of_order');
  expectCode(await service.submitStep(id, { stepIndex: 1, txHash: '0x1234' }, CONTEXT), 'invalid_input');
  assert.equal(verifier.calls.length, 0);
});

test('pending: the same hash can be reported again; another hash for the step cannot', async () => {
  const { service, verifier, id, intentHash } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  const txHash = hash();
  const first = await service.submitStep(id, { stepIndex: 1, txHash }, CONTEXT);
  expectCode(first, 'tx_pending', true);
  assert.equal(executionTicketStore.get(id, clock)?.status, 'executing', 'something may be on chain now');

  expectCode(await service.submitStep(id, { stepIndex: 1, txHash: hash() }, CONTEXT), 'step_already_submitted');
  verifier.answer(txHash, verifier.confirmed(txHash));
  const second = expectOk(await service.submitStep(id, { stepIndex: 1, txHash }, CONTEXT));
  assert.equal(second.ok && second.ticket.executedSteps, 1);
});

test('a hash already used by another ticket is refused', async () => {
  const a = await setup();
  const b = await setup();
  a.service.approve(a.id, { intentHash: a.intentHash }, CONTEXT);
  b.service.approve(b.id, { intentHash: b.intentHash }, CONTEXT);
  const txHash = hash();
  a.verifier.answer(txHash, a.verifier.confirmed(txHash));
  expectOk(await a.service.submitStep(a.id, { stepIndex: 1, txHash }, CONTEXT));
  expectCode(await b.service.submitStep(b.id, { stepIndex: 1, txHash }, CONTEXT), 'tx_hash_reused');
});

test('a transaction that is not for this ticket changes nothing and frees the step', async () => {
  const { service, verifier, id, intentHash } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  const wrong = hash();
  verifier.answer(wrong, { kind: 'not_for_ticket', reason: 'wrong_sender' });
  expectCode(await service.submitStep(id, { stepIndex: 1, txHash: wrong }, CONTEXT), 'tx_not_for_ticket');
  const right = hash();
  verifier.answer(right, verifier.confirmed(right));
  expectOk(await service.submitStep(id, { stepIndex: 1, txHash: right }, CONTEXT));
});

test('step N must have a higher nonce than step N-1', async () => {
  const { service, verifier, id, intentHash } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  const one = hash();
  verifier.answer(one, verifier.confirmed(one, { nonce: 5 }));
  expectOk(await service.submitStep(id, { stepIndex: 1, txHash: one }, CONTEXT));
  const older = hash();
  verifier.answer(older, verifier.confirmed(older, { nonce: 4 }));
  expectCode(await service.submitStep(id, { stepIndex: 2, txHash: older }, CONTEXT), 'tx_not_for_ticket');
  assert.equal(executionTicketStore.get(id, clock)?.executedSteps, 1);
});

test('a replaced (sped-up) transaction is recorded under the hash that was mined', async () => {
  const { service, verifier, id, intentHash } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  const sent = hash();
  const replacement = hash();
  verifier.answer(sent, verifier.confirmed(replacement));
  const response = expectOk(await service.submitStep(id, { stepIndex: 1, txHash: sent }, CONTEXT));
  assert.equal(response.ok && response.steps[0]?.txHash, replacement);
});

test('a reverted step fails the ticket and keeps the count of steps that landed', async () => {
  const { service, verifier, id, intentHash } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  const one = hash();
  verifier.answer(one, verifier.confirmed(one));
  await service.submitStep(id, { stepIndex: 1, txHash: one }, CONTEXT);
  const two = hash();
  verifier.answer(two, { kind: 'reverted', txHash: two, blockNumber: '102', nonce: 99 });
  const response = expectOk(await service.submitStep(id, { stepIndex: 2, txHash: two }, CONTEXT));
  if (!response.ok) return;
  assert.equal(response.ticket.status, 'failed');
  assert.equal(response.ticket.reasonCode, 'tx_reverted');
  assert.equal(response.ticket.executedSteps, 1);
  expectCode(await service.submitStep(id, { stepIndex: 2, txHash: hash() }, CONTEXT), 'invalid_state');
});

test('a mined transaction that differs from the request fails the ticket with the field', async () => {
  const { service, verifier, id, intentHash } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  const txHash = hash();
  verifier.answer(txHash, { kind: 'mismatch', field: 'to', txHash, blockNumber: '101', nonce: 1 });
  const response = expectOk(await service.submitStep(id, { stepIndex: 1, txHash }, CONTEXT));
  assert.equal(response.ok && response.ticket.status, 'failed');
  assert.equal(response.ok && response.ticket.reasonCode, 'tx_mismatch_to');
  assert.equal(response.ok && response.steps[0]?.status, 'mismatch');
});

test('a verifier that throws or cannot reach the chain is retryable and changes nothing', async () => {
  const { service, verifier, id, intentHash } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  const txHash = hash();
  verifier.answer(txHash, new Error('rpc down'), { kind: 'unavailable', reason: 'no_rpc_for_chain' });
  expectCode(await service.submitStep(id, { stepIndex: 1, txHash }, CONTEXT), 'verifier_unavailable', true);
  expectCode(await service.submitStep(id, { stepIndex: 1, txHash }, CONTEXT), 'verifier_unavailable', true);
  assert.equal(executionTicketStore.get(id, clock)?.executedSteps, 0);
});

test('two identical submits at once settle the step once', async () => {
  const { service, verifier, id, intentHash } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  const txHash = hash();
  verifier.answer(txHash, verifier.confirmed(txHash), verifier.confirmed(txHash));
  const [a, b] = await Promise.all([
    service.submitStep(id, { stepIndex: 1, txHash }, CONTEXT),
    service.submitStep(id, { stepIndex: 1, txHash }, CONTEXT),
  ]);
  assert.ok(a.ok && b.ok);
  assert.equal(executionTicketStore.get(id, clock)?.executedSteps, 1);
  assert.equal(executionTicketStore.listSteps(id).length, 1);
});

// --- Rejecting ---------------------------------------------------------------------------------------------------

test('the user can reject before approving, after approving, and between steps', async () => {
  const before = await setup();
  assert.equal(expectOk(before.service.reject(before.id, {}, CONTEXT)).ok && executionTicketStore.get(before.id, clock)?.reasonCode, 'user_rejected');

  const approved = await setup();
  approved.service.approve(approved.id, { intentHash: approved.intentHash }, CONTEXT);
  expectOk(approved.service.reject(approved.id, { reasonCode: 'wallet_rejected' }, CONTEXT));
  assert.equal(executionTicketStore.get(approved.id, clock)?.reasonCode, 'wallet_rejected');

  const between = await setup();
  between.service.approve(between.id, { intentHash: between.intentHash }, CONTEXT);
  const one = hash();
  between.verifier.answer(one, between.verifier.confirmed(one));
  await between.service.submitStep(between.id, { stepIndex: 1, txHash: one }, CONTEXT);
  const rejected = expectOk(between.service.reject(between.id, { reasonCode: 'Free text 0xabc' }, CONTEXT));
  assert.equal(rejected.ok && rejected.ticket.executedSteps, 1, 'what landed stays recorded');
  assert.equal(rejected.ok && rejected.ticket.reasonCode, 'invalid_reason_code');
  expectCode(between.service.reject(between.id, {}, CONTEXT), 'invalid_state');
});

test('a ticket cannot be rejected while a sent transaction is still pending', async () => {
  const { service, id, intentHash } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  await service.submitStep(id, { stepIndex: 1, txHash: hash() }, CONTEXT);
  expectCode(service.reject(id, {}, CONTEXT), 'step_pending');
});

// --- Model view --------------------------------------------------------------------------------------------------

test("the model's view of a ticket holds only status and counts", async () => {
  const { service, verifier, id, intentHash } = await setup();
  service.approve(id, { intentHash }, CONTEXT);
  const txHash = hash();
  verifier.answer(txHash, verifier.confirmed(txHash));
  const response = await service.submitStep(id, { stepIndex: 1, txHash }, CONTEXT);
  assert.ok(response.ok);
  if (!response.ok) return;
  const status = toExecutionStatus(response.ticket);
  assert.deepEqual(status, { ticketId: id, status: 'executing', stepCount: 3, executedSteps: 1, reasonCode: null });
  const visible = JSON.stringify(status).toLowerCase();
  for (const secret of [...SECRETS, txHash, intentHash]) assert.ok(!visible.includes(secret.toLowerCase()));
});
