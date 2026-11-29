import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ExecutionStepRecord } from '../../../src/domain/execution-ticket.js';
import {
  createStepWatcher,
  defaultRetryDelayMs,
  type StepRef,
  type VerifyStepResult,
} from '../../../src/execution/index.js';

const WAITING: VerifyStepResult = { outcome: 'waiting', code: 'tx_pending' };
const SKIPPED: VerifyStepResult = { outcome: 'skipped' };

/** verifyStep answers from a per-step script; the last answer repeats. */
function fakeService(script: Record<string, VerifyStepResult[]>) {
  const calls: string[] = [];
  return {
    calls,
    async verifyStep(ref: StepRef): Promise<VerifyStepResult> {
      const key = `${ref.ticketId}#${ref.stepIndex}`;
      calls.push(key);
      const answers = script[key] ?? [SKIPPED];
      return answers.length > 1 ? answers.shift()! : answers[0]!;
    },
  };
}

function pendingStep(ticketId: string, stepIndex: number): ExecutionStepRecord {
  return {
    ticketId, stepIndex, txHash: `0x${'1'.repeat(64)}`, status: 'submitted',
    blockNumber: null, nonce: null, reasonCode: null, createdAt: 0, updatedAt: 0,
  };
}

const noPending = { listPendingSteps: () => [] };

test('a tracked step is checked until it is no longer waiting', async () => {
  const service = fakeService({ 't#1': [WAITING, WAITING, SKIPPED] });
  const watcher = createStepWatcher({ service, store: noPending, retryDelayMs: () => 0, logger: null });
  watcher.start();
  watcher.track({ ticketId: 't', stepIndex: 1 });
  await watcher.idle();
  assert.deepEqual(service.calls, ['t#1', 't#1', 't#1']);
  assert.equal(watcher.watching, 0);
  await watcher.stop();
});

test('the same step is never watched twice at once', async () => {
  const service = fakeService({ 't#1': [WAITING, SKIPPED] });
  const watcher = createStepWatcher({ service, store: noPending, retryDelayMs: () => 0, logger: null });
  watcher.start();
  for (let i = 0; i < 5; i += 1) watcher.track({ ticketId: 't', stepIndex: 1 });
  assert.equal(watcher.watching, 1);
  await watcher.idle();
  assert.deepEqual(service.calls, ['t#1', 't#1']);
  await watcher.stop();
});

test('start resumes every step left waiting in the store', async () => {
  const service = fakeService({});
  const store = { listPendingSteps: () => [pendingStep('a', 1), pendingStep('b', 2)] };
  const watcher = createStepWatcher({ service, store, retryDelayMs: () => 0, logger: null });
  watcher.start();
  await watcher.idle();
  assert.deepEqual(service.calls.sort(), ['a#1', 'b#2']);
  await watcher.stop();
});

test('a verifyStep that throws is treated as waiting, not as the end', async () => {
  let calls = 0;
  const service = {
    async verifyStep(): Promise<VerifyStepResult> {
      calls += 1;
      if (calls === 1) throw new Error('boom');
      return SKIPPED;
    },
  };
  const watcher = createStepWatcher({ service, store: noPending, retryDelayMs: () => 0, logger: null });
  watcher.start();
  watcher.track({ ticketId: 't', stepIndex: 1 });
  await watcher.idle();
  assert.equal(calls, 2);
  await watcher.stop();
});

test('stop ends loops that are waiting to retry, and nothing is tracked while stopped', async () => {
  const service = fakeService({ 't#1': [WAITING] });
  const watcher = createStepWatcher({ service, store: noPending, retryDelayMs: () => 60_000, logger: null });
  watcher.start();
  watcher.track({ ticketId: 't', stepIndex: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  const started = Date.now();
  await watcher.stop();
  assert.ok(Date.now() - started < 1_000, 'stop does not wait for the retry delay');
  assert.equal(watcher.watching, 0);
  watcher.track({ ticketId: 't', stepIndex: 2 });
  assert.equal(watcher.watching, 0);
});

test('the default retry delay backs off and is capped', () => {
  assert.deepEqual([1, 2, 3, 6, 20].map(defaultRetryDelayMs), [1_000, 2_000, 4_000, 30_000, 30_000]);
});

test('confirmation invokes its continuation without a browser or another submitted step', async () => {
  const ticket = { id: 'approval', status: 'succeeded' } as import('../../../src/domain/execution-ticket.js').ExecutionTicket;
  const service = fakeService({ 'approval#1': [WAITING, { outcome: 'settled', ticket }] });
  const continued: string[] = [];
  const watcher = createStepWatcher({
    service, store: noPending, logger: null, retryDelayMs: () => 0,
    onSettled: async (confirmed) => { continued.push(confirmed.id); },
  });
  watcher.start();
  watcher.track({ ticketId: 'approval', stepIndex: 1 });
  await watcher.idle();
  assert.deepEqual(continued, ['approval']);
  assert.deepEqual(service.calls, ['approval#1', 'approval#1']);
  await watcher.stop();
});

test('a failed continuation does not repeat verification or undo the confirmation', async () => {
  const ticket = { id: 'approval', status: 'succeeded' } as import('../../../src/domain/execution-ticket.js').ExecutionTicket;
  const service = fakeService({ 'approval#1': [{ outcome: 'settled', ticket }] });
  const watcher = createStepWatcher({
    service, store: noPending, logger: null,
    onSettled: async () => { throw new Error('quote unavailable'); },
  });
  watcher.start();
  watcher.track({ ticketId: 'approval', stepIndex: 1 });
  await watcher.idle();
  assert.equal(ticket.status, 'succeeded');
  assert.deepEqual(service.calls, ['approval#1']);
  await watcher.stop();
});
