import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, test } from 'node:test';

import { closeDatabase, initDatabase, execute } from '../../../src/db/index.js';
import { ticketHasBlockedRecipient } from '../../../src/execution/blocked-recipient.js';
import {
  createExecutionService,
  type ExecutionService,
  createInProcessExecutionEvents,
  toExecutionStatus,
  type ExecutionResponse,
  type ReconcileEvidence,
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

afterEach(() => { execute('DELETE FROM execution_wallet_claims'); execute('DELETE FROM execution_trxn_reference'); execute('DELETE FROM trxn_status'); });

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
  reconcileAnswers: ReconcileEvidence[] = [];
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

  async reconcile(): Promise<ReconcileEvidence> {
    return this.reconcileAnswers.shift() ?? {
      kind: 'not_found',
      latestNonce: 0,
      pendingNonce: 0,
      scannedFromBlock: '100',
      scannedToBlock: '101',
    };
  }
}

let runCounter = 0;
async function setup(store = executionTicketStore) {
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
    store,
    verifier,
    now: () => clock,
    logger: null,
    events,
  });
  const id = ticket.id;
  /** What the client and the watcher do together: report the hash, then the chain is checked. */
  async function send(stepIndex: number, txHash: `0x${string}`) {
    const response = submitAuthorized(service, id, stepIndex, txHash);
    const verified = response.ok ? await service.verifyStep({ ticketId: id, stepIndex }) : undefined;
    return { response, verified };
  }
  return { ticket, verifier, service, id, intentHash: ticket.intentHash, updates, submitted, send };
}

function expectOk(response: ExecutionResponse) {
  assert.ok(response.ok, `expected ok, got ${response.ok ? '' : response.code}`);
  return response;
}

function authorize(service: ExecutionService, id: string, stepIndex: number): string {
  const current = expectOk(service.getTicket(id, CONTEXT));
  const existing = current.steps.find((step) => step.stepIndex === stepIndex);
  const claimed = existing ?? expectOk(service.claimStep(id, { stepIndex }, CONTEXT)).steps.at(-1)!;
  assert.ok(claimed.attemptId);
  if (claimed.status === 'claiming') expectOk(service.authorizeWallet(id, { stepIndex, attemptId: claimed.attemptId }, CONTEXT));
  return claimed.attemptId;
}

function submitAuthorized(service: ExecutionService, id: string, stepIndex: number, txHash: string) {
  return service.submitStep(id, { stepIndex, txHash, attemptId: authorize(service, id, stepIndex) }, CONTEXT);
}

function expectCode(response: ExecutionResponse, code: string, retryable = false) {
  assert.equal(response.ok, false);
  if (response.ok) return;
  assert.equal(response.code, code);
  assert.equal(response.retryable, retryable);
}

// --- Happy path --------------------------------------------------------------------------------------------------

test('a newly blocked destination prevents an existing ticket from opening the wallet', async () => {
  const { ticket, verifier, id } = await setup();
  let blocked = false;
  const service = createExecutionService({ store: executionTicketStore, verifier, now: () => clock, logger: null,
    hasBlockedRecipient: (current) => ticketHasBlockedRecipient(current,
      (_userId, address) => blocked && address.toLowerCase() === ticket.transactionRequests[0]!.to.toLowerCase()),
  });
  blocked = true;
  expectCode(service.claimStep(id, { stepIndex: 1 }, CONTEXT), 'recipient_blocked');
  const after = expectOk(service.getTicket(id, CONTEXT)).ticket;
  assert.equal(after.status, 'rejected');
  assert.equal(after.reasonCode, 'recipient_blocked');
});

test('a block added after claim prevents wallet authorization', async () => {
  const { ticket, verifier, id } = await setup();
  let blocked = false;
  const service = createExecutionService({ store: executionTicketStore, verifier, now: () => clock, logger: null,
    hasBlockedRecipient: (current) => ticketHasBlockedRecipient(current,
      (_userId, address) => blocked && address.toLowerCase() === ticket.transactionRequests[0]!.to.toLowerCase()),
  });
  const claimed = expectOk(service.claimStep(id, { stepIndex: 1 }, CONTEXT));
  const attemptId = claimed.steps[0]!.attemptId!;
  blocked = true;
  expectCode(service.authorizeWallet(id, { stepIndex: 1, attemptId }, CONTEXT), 'recipient_blocked');
  assert.equal(expectOk(service.getTicket(id, CONTEXT)).ticket.status, 'rejected');
});

test('dependent signing waits for confirmation; rejecting a prerequisite skips its descendants only', async () => {
  const first = await setup();
  execute("UPDATE simulation_results SET final_json = json_set(final_json, '$.handoff.transactionRequests[1].dependsOn', json('[1]')) WHERE id = ?", [first.id]);
  const txHash = hash();
  expectOk(submitAuthorized(first.service, first.id, 1, txHash));
  expectCode(first.service.claimStep(first.id, { stepIndex: 2 }, CONTEXT), 'step_pending');
  first.verifier.answer(txHash, first.verifier.confirmed(txHash));
  await first.service.verifyStep({ ticketId: first.id, stepIndex: 1 });
  const claim = expectOk(first.service.claimStep(first.id, { stepIndex: 2 }, CONTEXT));
  expectOk(first.service.releaseClaim(first.id, { stepIndex: 2, attemptId: claim.steps.find((s) => s.stepIndex === 2)!.attemptId! }, CONTEXT));

  const second = await setup();
  execute("UPDATE simulation_results SET final_json = json_set(final_json, '$.handoff.transactionRequests[1].dependsOn', json('[1]')) WHERE id = ?", [second.id]);
  const attemptId = authorize(second.service, second.id, 1);
  const skipped = expectOk(second.service.releaseClaim(second.id, { stepIndex: 1, attemptId, walletRejected: true }, CONTEXT));
  assert.equal(skipped.steps.find((s) => s.stepIndex === 2)?.reasonCode, 'dependency_failed');
  assert.equal(skipped.steps.some((s) => s.stepIndex === 3), false, 'unrelated transfer remains available');
  expectOk(second.service.claimStep(second.id, { stepIndex: 3 }, CONTEXT));
});

test('claim, then three steps: each is recorded at once and settled by verification', async () => {
  const { service, verifier, id, send } = await setup();
  expectOk(service.claimStep(id, { stepIndex: 1 }, CONTEXT));

  for (const stepIndex of [1, 2, 3]) {
    const txHash = hash();
    verifier.answer(txHash, verifier.confirmed(txHash));
    const { response, verified } = await send(stepIndex, txHash);
    const recorded = expectOk(response);
    assert.equal(recorded.ok && recorded.ticket.executedSteps, stepIndex - 1, 'submit does not wait for the chain');
    assert.equal(recorded.ok && recorded.steps.at(-1)?.status, 'submitted');
    assert.equal(verified?.outcome, 'settled');
    if (verified?.outcome !== 'settled') return;
    assert.equal(verified.ticket.executedSteps, stepIndex);
    assert.equal(verified.ticket.status, stepIndex === 3 ? 'succeeded' : 'executing');
  }

  const final = expectOk(service.getTicket(id, CONTEXT));
  assert.deepEqual(final.ok && final.steps.map((step) => [step.stepIndex, step.status]), [[1, 'confirmed'], [2, 'confirmed'], [3, 'confirmed']]);
  assert.equal(verifier.calls[0]?.afterBlock, 100n, 'the simulated block bounds what counts');
});

test('every change is published with the full current state', async () => {
  const { service, verifier, id, send, updates } = await setup();
  service.claimStep(id, { stepIndex: 1 }, CONTEXT);
  const txHash = hash();
  verifier.answer(txHash, verifier.confirmed(txHash));
  await send(1, txHash);
  assert.deepEqual(updates.map((update) => [update.ticket.status, update.ticket.executedSteps, update.steps.length]), [
    ['awaiting_approval', 0, 1],
    ['executing', 0, 1],
    ['executing', 0, 1],
    ['executing', 1, 1],
  ]);
  service.getTicket(id, CONTEXT);
  assert.equal(updates.length, 4, 'reads publish nothing');
});

// --- Ownership and expiry ----------------------------------------------------------------------------------------

test("another user's ticket looks like no ticket at all", async () => {
  const { service, id } = await setup();
  expectCode(service.getTicket(id, OTHER_USER), 'ticket_not_found');
  expectCode(service.claimStep(id, { stepIndex: 1 }, OTHER_USER), 'ticket_not_found');
  expectCode(service.reject(id, {}, OTHER_USER), 'ticket_not_found');
  expectCode(service.submitStep(id, { stepIndex: 1, txHash: hash() }, OTHER_USER), 'ticket_not_found');
  expectCode(service.getTicket('missing', CONTEXT), 'ticket_not_found');
  assert.equal(executionTicketStore.get(id, clock)?.status, 'awaiting_approval');
});

test('an expired ticket cannot be claimed', async () => {
  const { service, id } = await setup();
  clock += TTL;
  expectCode(service.claimStep(id, { stepIndex: 1 }, CONTEXT), 'ticket_expired');
  clock += 1;
});

test('step can be claimed and submitted directly from awaiting_approval, and TTL never blocks reporting after claim', async () => {
  const { service, id } = await setup();
  const claimed = expectOk(service.claimStep(id, { stepIndex: 1 }, CONTEXT));
  assert.equal(claimed.ok && claimed.ticket.status, 'awaiting_approval');
  assert.equal(claimed.ok && claimed.steps[0]?.status, 'claiming');
  // Concurrent claim fails.
  expectCode(service.claimStep(id, { stepIndex: 1 }, CONTEXT), 'step_already_submitted');
  // Even after TTL elapses, reporting the broadcast txHash succeeds.
  const attemptId = authorize(service, id, 1);
  clock += TTL + 1;
  const txHash = hash();
  const submitted = expectOk(service.submitStep(id, { stepIndex: 1, txHash, attemptId }, CONTEXT));
  assert.equal(submitted.ok && submitted.steps[0]?.status, 'submitted');
});

// --- Submitting and verifying ------------------------------------------------------------------------------------

test('steps are submitted strictly in order', async () => {
  const { service, id, intentHash, submitted } = await setup();
  authorize(service, id, 1);
  expectCode(service.submitStep(id, { stepIndex: 2, txHash: hash() }, CONTEXT), 'step_out_of_order');
  expectCode(service.submitStep(id, { stepIndex: 0, txHash: hash() }, CONTEXT), 'step_out_of_order');
  expectCode(service.submitStep(id, { stepIndex: 1, txHash: '0x1234' }, CONTEXT), 'invalid_input');
  assert.equal(submitted.length, 0);
});

test('pending: verification waits; the same hash can be reported again, another hash cannot', async () => {
  const { service, verifier, id, intentHash, send } = await setup();
  service.claimStep(id, { stepIndex: 1 }, CONTEXT);
  const txHash = hash();
  const first = await send(1, txHash);
  assert.deepEqual(first.verified, { outcome: 'waiting', code: 'tx_pending' });
  assert.equal(executionTicketStore.get(id, clock)?.status, 'executing', 'something may be on chain now');

  expectCode(service.submitStep(id, { stepIndex: 1, txHash: hash() }, CONTEXT), 'step_already_submitted');
  expectOk(submitAuthorized(service, id, 1, txHash));
  verifier.answer(txHash, verifier.confirmed(txHash));
  const second = await service.verifyStep({ ticketId: id, stepIndex: 1 });
  assert.equal(second.outcome === 'settled' && second.ticket.executedSteps, 1);
});

test('a hash already used by another ticket is refused', async () => {
  const a = await setup();
  const b = await setup();
  a.service.claimStep(a.id, { stepIndex: 1 }, CONTEXT);
  b.service.claimStep(b.id, { stepIndex: 1 }, CONTEXT);
  const txHash = hash();
  a.verifier.answer(txHash, a.verifier.confirmed(txHash));
  await a.send(1, txHash);
  expectCode(submitAuthorized(b.service, b.id, 1, txHash), 'tx_hash_reused');
});

test('a transaction that is not for this ticket frees the step and says so', async () => {
  const { service, verifier, id, intentHash, send, updates } = await setup();
  service.claimStep(id, { stepIndex: 1 }, CONTEXT);
  const wrong = hash();
  verifier.answer(wrong, { kind: 'not_for_ticket', reason: 'wrong_sender' });
  const { verified } = await send(1, wrong);
  assert.equal(verified?.outcome, 'released');
  assert.deepEqual(updates.at(-1)?.notice, { stepIndex: 1, code: 'tx_not_for_ticket', txHash: wrong });
  assert.equal(updates.at(-1)?.steps[0]?.status, 'signing');
  const right = hash();
  verifier.answer(right, verifier.confirmed(right));
  assert.equal((await send(1, right)).verified?.outcome, 'settled');
});

test('step N must have a higher nonce than step N-1', async () => {
  const { service, verifier, id, intentHash, send } = await setup();
  service.claimStep(id, { stepIndex: 1 }, CONTEXT);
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
  service.claimStep(id, { stepIndex: 1 }, CONTEXT);
  const sent = hash();
  const replacement = hash();
  verifier.answer(sent, verifier.confirmed(replacement));
  await send(1, sent);
  assert.equal(executionTicketStore.listSteps(id)[0]?.txHash, replacement);
});

test('a reverted step preserves confirmed items and allows remaining transactions', async () => {
  const { service, verifier, id, intentHash, send } = await setup();
  service.claimStep(id, { stepIndex: 1 }, CONTEXT);
  const one = hash();
  verifier.answer(one, verifier.confirmed(one));
  await send(1, one);
  const two = hash();
  verifier.answer(two, { kind: 'reverted', txHash: two, blockNumber: '102', nonce: 99 });
  const { verified } = await send(2, two);
  assert.equal(verified?.outcome, 'settled');
  if (verified?.outcome !== 'settled') return;
  assert.equal(verified.ticket.status, 'executing');
  assert.equal(verified.ticket.executedSteps, 1);
  expectCode(service.submitStep(id, { stepIndex: 2, txHash: hash() }, CONTEXT), 'step_already_submitted');
  expectOk(service.claimStep(id, { stepIndex: 3 }, CONTEXT));
});

test('a mined transaction that differs from the request fails the ticket with the field', async () => {
  const { service, verifier, id, intentHash, send } = await setup();
  service.claimStep(id, { stepIndex: 1 }, CONTEXT);
  const txHash = hash();
  verifier.answer(txHash, { kind: 'mismatch', field: 'to', txHash, blockNumber: '101', nonce: 1 });
  const { verified } = await send(1, txHash);
  assert.equal(verified?.outcome === 'settled' && verified.ticket.reasonCode, 'tx_mismatch_to');
  assert.equal(executionTicketStore.listSteps(id)[0]?.status, 'mismatch');
});

test('a verifier that throws or cannot reach the chain leaves the step waiting', async () => {
  const { service, verifier, id, intentHash, send } = await setup();
  service.claimStep(id, { stepIndex: 1 }, CONTEXT);
  const txHash = hash();
  verifier.answer(txHash, new Error('rpc down'), { kind: 'unavailable', reason: 'no_rpc_for_chain' });
  assert.deepEqual((await send(1, txHash)).verified, { outcome: 'waiting', code: 'verifier_unavailable' });
  assert.deepEqual(await service.verifyStep({ ticketId: id, stepIndex: 1 }), { outcome: 'waiting', code: 'verifier_unavailable' });
  assert.equal(executionTicketStore.listSteps(id)[0]?.status, 'submitted');
});

test('two verifications of the same step at once settle it once', async () => {
  const { service, verifier, id, intentHash } = await setup();
  service.claimStep(id, { stepIndex: 1 }, CONTEXT);
  const txHash = hash();
  verifier.answer(txHash, verifier.confirmed(txHash), verifier.confirmed(txHash));
  submitAuthorized(service, id, 1, txHash);
  const results = await Promise.all([
    service.verifyStep({ ticketId: id, stepIndex: 1 }),
    service.verifyStep({ ticketId: id, stepIndex: 1 }),
  ]);
  assert.deepEqual(results.map((result) => result.outcome).sort(), ['settled', 'skipped']);
  assert.equal(executionTicketStore.get(id, clock)?.executedSteps, 1);
});

test('manual recovery leaves an interrupted attempt unchanged until the supplied hash matches', async () => {
  let failSettlement = true;
  const { service, verifier, id } = await setup({
    ...executionTicketStore,
    transition(ticketId, change) {
      if (failSettlement && change.executedSteps === 1) throw new Error('injected persistence failure');
      return executionTicketStore.transition(ticketId, change);
    },
  });
  const attemptId = authorize(service, id, 1);
  const txHash = hash();
  const input = { attemptId, txHash, stepIndex: 1 };
  expectCode(await service.recoverStep(id, input, OTHER_USER), 'ticket_not_found');
  expectCode(await service.recoverStep(id, { ...input, attemptId: 'stale' }, CONTEXT), 'invalid_state');
  expectCode(await service.recoverStep(id, input, CONTEXT), 'tx_pending', true);
  verifier.answer(txHash, { kind: 'not_for_ticket', reason: 'wrong_sender' });
  expectCode(await service.recoverStep(id, input, CONTEXT), 'tx_not_for_ticket');
  verifier.answer(txHash, verifier.confirmed(txHash), verifier.confirmed(txHash));
  expectCode(await service.recoverStep(id, input, CONTEXT), 'conflict', true);
  assert.deepEqual(executionTicketStore.listSteps(id).map((step) => [step.status, step.txHash]), [['signing', null]]);
  failSettlement = false;
  const recovered = expectOk(await service.recoverStep(id, input, CONTEXT));
  assert.equal(recovered.ticket.executedSteps, 1);
  assert.equal(recovered.steps[0]?.status, 'confirmed');
  assert.equal(recovered.steps[0]?.txHash, txHash);
});

test('failed ticket advancement rolls back settlement and permits verification of the same hash', async () => {
  let fail = true;
  const { service, verifier, id } = await setup({
    ...executionTicketStore,
    transition(ticketId, change) {
      if (fail && change.executedSteps === 1) throw new Error('injected persistence failure');
      return executionTicketStore.transition(ticketId, change);
    },
  });
  const txHash = hash();
  verifier.answer(txHash, verifier.confirmed(txHash), verifier.confirmed(txHash));
  expectOk(submitAuthorized(service, id, 1, txHash));
  assert.deepEqual(await service.verifyStep({ ticketId: id, stepIndex: 1 }), { outcome: 'skipped' });
  assert.equal(executionTicketStore.listSteps(id)[0]?.status, 'submitted');
  assert.equal(executionTicketStore.get(id, clock)?.executedSteps, 0);
  fail = false;
  assert.equal((await service.verifyStep({ ticketId: id, stepIndex: 1 })).outcome, 'settled');
});

test('verifying a step that is not waiting does nothing', async () => {
  const { service, verifier, id, intentHash } = await setup();
  assert.deepEqual(await service.verifyStep({ ticketId: id, stepIndex: 1 }), { outcome: 'skipped' });
  assert.deepEqual(await service.verifyStep({ ticketId: 'missing', stepIndex: 1 }), { outcome: 'skipped' });
  service.claimStep(id, { stepIndex: 1 }, CONTEXT);
  assert.deepEqual(await service.verifyStep({ ticketId: id, stepIndex: 1 }), { outcome: 'skipped' });
  assert.equal(verifier.calls.length, 0);
});

// --- Rejecting ---------------------------------------------------------------------------------------------------

test('the user can reject before approving, after approving, and between steps', async () => {
  const early = await setup();
  expectOk(early.service.reject(early.id, {}, CONTEXT));
  assert.equal(executionTicketStore.get(early.id, clock)?.reasonCode, 'user_rejected');

  const approved = await setup();
  approved.service.claimStep(approved.id, { stepIndex: 1 }, CONTEXT);
  const held = expectOk(approved.service.getTicket(approved.id, CONTEXT)).steps[0]!;
  approved.service.releaseClaim(approved.id, { stepIndex: 1, attemptId: held.attemptId! }, CONTEXT);
  expectOk(approved.service.reject(approved.id, { reasonCode: 'wallet_rejected' }, CONTEXT));
  assert.equal(executionTicketStore.get(approved.id, clock)?.reasonCode, 'wallet_rejected');

  const between = await setup();
  between.service.claimStep(between.id, { stepIndex: 1 }, CONTEXT);
  const one = hash();
  between.verifier.answer(one, between.verifier.confirmed(one));
  await between.send(1, one);
  const rejected = expectOk(between.service.reject(between.id, { reasonCode: 'Free text 0xabc' }, CONTEXT));
  assert.equal(rejected.ok && rejected.ticket.executedSteps, 1, 'what landed stays recorded');
  assert.equal(rejected.ticket.status, 'partially_succeeded');
  assert.equal(rejected.steps.find((step) => step.status === 'skipped')?.reasonCode, 'invalid_reason_code');
  expectCode(between.service.reject(between.id, {}, CONTEXT), 'invalid_state');
});

test('cancelling the rest preserves already submitted transactions', async () => {
  const { service, id, intentHash } = await setup();
  service.claimStep(id, { stepIndex: 1 }, CONTEXT);
  submitAuthorized(service, id, 1, hash());
  const cancelled = expectOk(service.reject(id, {}, CONTEXT));
  assert.equal(cancelled.ticket.status, 'executing');
  assert.equal(cancelled.steps.filter((step) => step.status === 'submitted').length, 1);
  assert.equal(cancelled.steps.filter((step) => step.status === 'skipped').length, 2);
});

// --- Model view --------------------------------------------------------------------------------------------------

test("the model's view of a ticket holds only status and counts", async () => {
  const { service, verifier, id, intentHash, send } = await setup();
  service.claimStep(id, { stepIndex: 1 }, CONTEXT);
  const txHash = hash();
  verifier.answer(txHash, verifier.confirmed(txHash));
  const { verified } = await send(1, txHash);
  assert.ok(verified?.outcome === 'settled');
  const status = toExecutionStatus(verified.ticket);
  assert.deepEqual(status, { ticketId: id, status: 'executing', stepCount: 3, executedSteps: 1, reasonCode: null });
  const visible = JSON.stringify(status).toLowerCase();
  for (const secret of [...SECRETS, txHash, intentHash]) assert.ok(!visible.includes(secret.toLowerCase()));
});


test('wallet rejection skips only that item, advances before receipts, and confirmations may arrive out of order', async () => {
  const { service, verifier, id } = await setup();
  const first = hash();
  expectOk(submitAuthorized(service, id, 1, first));
  const secondAttempt = authorize(service, id, 2);
  const skipped = expectOk(service.releaseClaim(id, { stepIndex: 2, attemptId: secondAttempt, walletRejected: true }, CONTEXT));
  assert.equal(skipped.steps.find((step) => step.stepIndex === 2)?.status, 'skipped');
  const third = hash();
  expectOk(submitAuthorized(service, id, 3, third));
  verifier.answer(third, verifier.confirmed(third, { nonce: 3 }));
  verifier.answer(first, verifier.confirmed(first, { nonce: 1 }));
  await service.verifyStep({ ticketId: id, stepIndex: 3 });
  await service.verifyStep({ ticketId: id, stepIndex: 1 });
  const final = expectOk(service.getTicket(id, CONTEXT));
  assert.equal(final.ticket.status, 'partially_succeeded');
  assert.equal(final.ticket.executedSteps, 2);
  assert.equal(final.steps.find((step) => step.stepIndex === 2)?.txHash, null);
});

test('an unresolved wallet request blocks other tickets until its hash is acknowledged', async () => {
  const first = await setup();
  const second = await setup();
  const attemptId = authorize(first.service, first.id, 1);
  expectCode(second.service.claimStep(second.id, { stepIndex: 1 }, CONTEXT), 'wallet_request_pending');
  expectOk(first.service.submitStep(first.id, { stepIndex: 1, attemptId, txHash: hash() }, CONTEXT));
  expectOk(second.service.claimStep(second.id, { stepIndex: 1 }, CONTEXT));
});


test('an integrity failure during the next preflight releases and skips that claim without another wallet prompt', async () => {
  const { service, verifier, id } = await setup();
  const one = hash();
  expectOk(submitAuthorized(service, id, 1, one));
  const claimed = expectOk(service.claimStep(id, { stepIndex: 2 }, CONTEXT));
  const attemptId = claimed.steps.find((step) => step.stepIndex === 2)!.attemptId!;
  verifier.answer(one, { kind: 'mismatch', field: 'to', txHash: one, blockNumber: '101', nonce: 1 });
  await service.verifyStep({ ticketId: id, stepIndex: 1 });
  expectCode(service.authorizeWallet(id, { stepIndex: 2, attemptId }, CONTEXT), 'invalid_state');
  const released = expectOk(service.releaseClaim(id, { stepIndex: 2, attemptId }, CONTEXT));
  assert.equal(released.ticket.status, 'failed');
  assert.deepEqual(released.steps.map((step) => step.status), ['mismatch','skipped','skipped']);
});

test('confirmed invocation failure releases a signing claim back to prepared, is idempotent, and unblocks other tickets', async () => {
  const first = await setup();
  const second = await setup();
  const attempt1 = authorize(first.service, first.id, 1);

  const blocked = second.service.claimStep(second.id, { stepIndex: 1 }, CONTEXT);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) {
    assert.equal(blocked.code, 'wallet_request_pending');
    assert.equal(blocked.blockingClaim?.ticketId, first.id);
    assert.equal(blocked.blockingClaim?.stepIndex, 1);
    assert.equal(blocked.blockingClaim?.attemptId, attempt1);
    assert.equal(blocked.blockingClaim?.status, 'signing');
  }

  // Confirmed invocation failure (walletRejected = false) releases the signing claim without skipping step 1.
  const released = expectOk(first.service.releaseClaim(first.id, { stepIndex: 1, attemptId: attempt1, walletRejected: false }, CONTEXT));
  assert.equal(released.steps.find((step) => step.stepIndex === 1), undefined);
  // Idempotent repeat release succeeds.
  expectOk(first.service.releaseClaim(first.id, { stepIndex: 1, attemptId: attempt1, walletRejected: false }, CONTEXT));

  // Second ticket can now claim the wallet, and stale attempt1 cannot touch the newer attempt on first ticket.
  const secondClaim = expectOk(second.service.claimStep(second.id, { stepIndex: 1 }, CONTEXT));
  const attempt2 = secondClaim.steps.find((step) => step.stepIndex === 1)!.attemptId!;
  expectOk(second.service.releaseClaim(second.id, { stepIndex: 1, attemptId: attempt2 }, CONTEXT));

  const newerAttempt = authorize(first.service, first.id, 1);
  assert.notEqual(newerAttempt, attempt1);
  expectCode(first.service.releaseClaim(first.id, { stepIndex: 1, attemptId: attempt1, walletRejected: false }, CONTEXT), 'invalid_state');
  expectCode(first.service.submitStep(first.id, { stepIndex: 1, attemptId: attempt1, txHash: hash() }, CONTEXT), 'step_already_submitted');
  // Newer attempt still holds the signing state intact.
  const current = expectOk(first.service.getTicket(first.id, CONTEXT));
  assert.equal(current.steps.find((step) => step.stepIndex === 1)?.attemptId, newerAttempt);
  assert.equal(current.steps.find((step) => step.stepIndex === 1)?.status, 'signing');
});

test('reconcileAttempt handles unstarted claiming, on-chain recovery, pending mempool, and refuses auto-release on unchanged nonce', async () => {
  // 1. Unstarted claiming attempt is safely released.
  const unstarted = await setup();
  const claimed = expectOk(unstarted.service.claimStep(unstarted.id, { stepIndex: 1 }, CONTEXT));
  const unstartedAttempt = claimed.steps.find((s) => s.stepIndex === 1)!.attemptId!;
  const released = await unstarted.service.reconcileAttempt(unstarted.id, { stepIndex: 1, attemptId: unstartedAttempt }, CONTEXT);
  assert.equal(released.ok, true);
  if (released.ok) assert.equal(released.reconcile?.outcome, 'released_unstarted');

  // 2. Signing attempt with unchanged nonce & no tx found on-chain is NOT auto-released.
  const uncertain = await setup();
  const uncertainAttempt = authorize(uncertain.service, uncertain.id, 1);
  uncertain.verifier.reconcileAnswers.push({
    kind: 'not_found',
    latestNonce: 5,
    pendingNonce: 5,
    scannedFromBlock: '100',
    scannedToBlock: '105',
  });
  const notFound = await uncertain.service.reconcileAttempt(uncertain.id, { stepIndex: 1, attemptId: uncertainAttempt }, CONTEXT);
  assert.equal(notFound.ok, true);
  if (notFound.ok) {
    assert.equal(notFound.reconcile?.outcome, 'not_found_on_chain');
    assert.equal(notFound.steps.find((s) => s.stepIndex === 1)?.status, 'signing');
  }

  uncertain.verifier.reconcileAnswers.push({ kind: 'possible_match', txHash: hash(), blockNumber: '105' });
  const possible = await uncertain.service.reconcileAttempt(uncertain.id, { stepIndex: 1, attemptId: uncertainAttempt }, CONTEXT);
  assert.equal(possible.ok, true);
  if (possible.ok) {
    assert.equal(possible.reconcile?.outcome, 'possible_match');
    assert.equal(possible.steps.find((s) => s.stepIndex === 1)?.status, 'signing');
  }

  // 3. Signing attempt with pending mempool evidence stays locked.
  uncertain.verifier.reconcileAnswers.push({
    kind: 'pending_mempool',
    latestNonce: 5,
    pendingNonce: 6,
    latestBlock: '105',
  });
  const mempool = await uncertain.service.reconcileAttempt(uncertain.id, { stepIndex: 1, attemptId: uncertainAttempt }, CONTEXT);
  assert.equal(mempool.ok, true);
  if (mempool.ok) {
    assert.equal(mempool.reconcile?.outcome, 'pending_mempool');
    assert.equal(mempool.steps.find((s) => s.stepIndex === 1)?.status, 'signing');
  }

  // 4. Signing attempt found on-chain is automatically attached and settled, freeing the wallet lock.
  const txHash = hash();
  uncertain.verifier.reconcileAnswers.push({
    kind: 'found',
    verification: { kind: 'confirmed', txHash, blockNumber: '106', nonce: 1 },
  });
  const recovered = await uncertain.service.reconcileAttempt(uncertain.id, { stepIndex: 1, attemptId: uncertainAttempt }, CONTEXT);
  assert.equal(recovered.ok, true);
  if (recovered.ok) {
    assert.equal(recovered.reconcile?.outcome, 'recovered_on_chain');
    assert.equal(recovered.steps.find((s) => s.stepIndex === 1)?.status, 'confirmed');
    assert.equal(recovered.steps.find((s) => s.stepIndex === 1)?.txHash, txHash);
  }
  // Idempotent repeat reconcile on already settled step.
  const again = await uncertain.service.reconcileAttempt(uncertain.id, { stepIndex: 1, attemptId: uncertainAttempt }, CONTEXT);
  assert.equal(again.ok, true);
  if (again.ok) assert.equal(again.reconcile?.outcome, 'already_settled');
});

test('reconcile does not release a claim that became a signing request before its atomic update', async () => {
  let ticketId = '';
  let attemptId = '';
  let authorizeBeforeAtomic = false;
  const store = {
    ...executionTicketStore,
    atomic: <T>(operation: () => T): T => {
      if (authorizeBeforeAtomic) {
        authorizeBeforeAtomic = false;
        assert.equal(executionTicketStore.authorizeWallet(ticketId, 1, attemptId), true);
        assert.equal(executionTicketStore.listSteps(ticketId).find((step) => step.stepIndex === 1)?.status, 'signing');
      }
      return executionTicketStore.atomic(operation);
    },
  };
  const setupResult = await setup(store);
  ticketId = setupResult.id;
  const claim = expectOk(setupResult.service.claimStep(ticketId, { stepIndex: 1 }, CONTEXT));
  attemptId = claim.steps.find((step) => step.stepIndex === 1)!.attemptId!;
  authorizeBeforeAtomic = true;

  const result = await setupResult.service.reconcileAttempt(ticketId, { stepIndex: 1, attemptId }, CONTEXT);
  expectCode(result, 'conflict', true);
  const current = expectOk(setupResult.service.getTicket(ticketId, CONTEXT));
  assert.equal(current.steps.find((step) => step.stepIndex === 1)?.status, 'signing');
});
