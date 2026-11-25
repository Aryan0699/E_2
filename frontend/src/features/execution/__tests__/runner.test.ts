import assert from 'node:assert/strict';
import { test } from 'vitest';

import { ExecutionApiNetworkError, type ExecutionApi } from '../api.js';
import {
  isUserRejection,
  pendingKey,
  runTicket,
  type PendingHashStore,
  type RunnerDependencies,
  type WalletPort,
} from '../runner.js';
import type { SendParameters } from '../transaction.js';
import type { ApiResult, Hex, StepRecord, Ticket, TicketUpdate } from '../types.js';

const ACCOUNT = '0x1111111111111111111111111111111111111111';
const ALICE = '0x2222222222222222222222222222222222222222';
const BOB = '0x3333333333333333333333333333333333333333';

function baseTicket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: 't1',
    requestId: 'r1',
    status: 'awaiting_approval',
    intentHash: `0x${'ab'.repeat(32)}`,
    chainId: 31337,
    account: { type: 'eoa', address: ACCOUNT },
    transactionRequests: [
      { stepIndex: 1, chainId: 31337, from: ACCOUNT, to: ALICE, value: '100', data: '0x' },
      { stepIndex: 2, chainId: 31337, from: ACCOUNT, to: BOB, value: '200', data: '0x', nonce: '7' },
    ],
    stepCount: 2,
    executedSteps: 0,
    reasonCode: null,
    simulation: null,
    plan: null,
    expiresAt: Date.now() + 60_000,
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  };
}

/**
 * An in-memory stand-in for the execution API + SSE: approve and submit change the ticket like the server does,
 * and "the chain" settles each submitted step with the answer queued for its hash (default: confirmed).
 */
class FakeBackend {
  ticket: Ticket;
  steps: StepRecord[] = [];
  readonly calls: string[] = [];
  readonly chainAnswers = new Map<string, 'confirmed' | 'reverted' | 'not_for_ticket' | 'pending'>();
  failReports = 0;
  #waiters: Array<{ predicate: (u: TicketUpdate) => boolean; resolve: (u: TicketUpdate) => void }> = [];
  /** The last update pushed to the client, as useTicket keeps it (notices included). */
  #latest: TicketUpdate | undefined;

  constructor(ticket: Ticket = baseTicket()) {
    this.ticket = ticket;
  }

  get update(): TicketUpdate {
    return { ticket: this.ticket, steps: [...this.steps] };
  }

  #ok(): ApiResult {
    return { ok: true, ticket: this.ticket, steps: [...this.steps] };
  }

  #publish(update: TicketUpdate = this.update): void {
    this.#latest = update;
    for (const waiter of [...this.#waiters]) {
      if (waiter.predicate(update)) {
        this.#waiters = this.#waiters.filter((other) => other !== waiter);
        waiter.resolve(update);
      }
    }
  }

  waitFor = (predicate: (u: TicketUpdate) => boolean): Promise<TicketUpdate> => {
    const latest = this.#latest ?? this.update;
    if (predicate(latest)) return Promise.resolve(latest);
    return new Promise((resolve) => this.#waiters.push({ predicate, resolve }));
  };

  readonly api: ExecutionApi = {
    getTicket: async () => this.#ok(),
    approve: async (_id, intentHash) => {
      this.calls.push('approve');
      if (intentHash !== this.ticket.intentHash) return { ok: false, code: 'intent_hash_mismatch', retryable: false };
      this.ticket = { ...this.ticket, status: 'approved' };
      return this.#ok();
    },
    submitStep: async (_id, stepIndex, txHash) => {
      this.calls.push(`submit:${stepIndex}:${txHash}`);
      if (this.failReports > 0) {
        this.failReports -= 1;
        throw new ExecutionApiNetworkError(new Error('offline'));
      }
      if (stepIndex !== this.ticket.executedSteps + 1) return { ok: false, code: 'step_out_of_order', retryable: false };
      this.steps = [...this.steps.filter((s) => s.stepIndex !== stepIndex), { stepIndex, txHash, status: 'submitted', blockNumber: null, nonce: null, reasonCode: null }];
      this.ticket = { ...this.ticket, status: 'executing' };
      const response = this.#ok();
      queueMicrotask(() => this.#settle(stepIndex, txHash));
      return response;
    },
    reject: async (_id, reasonCode) => {
      this.calls.push(`reject:${reasonCode}`);
      this.ticket = { ...this.ticket, status: 'rejected', reasonCode: reasonCode ?? 'user_rejected' };
      return this.#ok();
    },
    headers: () => ({}),
  };

  #settle(stepIndex: number, txHash: Hex): void {
    const answer = this.chainAnswers.get(txHash) ?? 'confirmed';
    if (answer === 'pending') return;
    if (answer === 'not_for_ticket') {
      this.steps = this.steps.filter((s) => s.stepIndex !== stepIndex);
      this.#publish({ ...this.update, notice: { stepIndex, code: 'tx_not_for_ticket', txHash } });
      return;
    }
    this.steps = this.steps.map((s) => (s.stepIndex === stepIndex ? { ...s, status: answer, blockNumber: '5' } : s));
    this.ticket = answer === 'confirmed'
      ? { ...this.ticket, executedSteps: stepIndex, status: stepIndex === this.ticket.stepCount ? 'succeeded' : 'executing' }
      : { ...this.ticket, status: 'failed', reasonCode: 'tx_reverted' };
    this.#publish();
  }

  /** Settles a step left pending earlier. */
  confirmLater(stepIndex: number, txHash: Hex): void {
    this.chainAnswers.set(txHash, 'confirmed');
    this.#settle(stepIndex, txHash);
  }
}

class FakeWallet implements WalletPort {
  readonly sent: SendParameters[] = [];
  readonly switched: number[] = [];
  connected: Hex | undefined = ACCOUNT;
  chain: number | undefined = 31337;
  fail: unknown;
  #count = 0;

  account = () => this.connected;
  chainId = () => this.chain;
  switchChain = async (chainId: number) => {
    this.switched.push(chainId);
    this.chain = chainId;
  };
  sendTransaction = async (parameters: SendParameters): Promise<Hex> => {
    if (this.fail) throw this.fail;
    this.sent.push(parameters);
    this.#count += 1;
    return `0x${this.#count.toString(16).padStart(64, '0')}`;
  };
}

function memoryStore(): PendingHashStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, get: (k) => data.get(k) ?? null, set: (k, v) => void data.set(k, v), remove: (k) => void data.delete(k) };
}

function deps(backend: FakeBackend, wallet: FakeWallet, pending = memoryStore()): RunnerDependencies {
  return { api: backend.api, wallet, pending, waitFor: backend.waitFor, sleep: async () => undefined };
}

test('approves, then sends every step unchanged, one at a time, until succeeded', async () => {
  const backend = new FakeBackend();
  const wallet = new FakeWallet();
  const outcome = await runTicket(backend.update, deps(backend, wallet));
  assert.equal(outcome.outcome, 'succeeded');
  assert.deepEqual(backend.calls.map((call) => call.split(':').slice(0, 2).join(':')), ['approve', 'submit:1', 'submit:2']);
  assert.deepEqual(wallet.sent.map((p) => [p.to, p.value, p.nonce]), [
    ['0x2222222222222222222222222222222222222222', 100n, undefined],
    ['0x3333333333333333333333333333333333333333', 200n, 7],
  ]);
  assert.equal(wallet.sent[0]?.account, '0x1111111111111111111111111111111111111111');
});

test('the wrong connected account sends nothing', async () => {
  const backend = new FakeBackend();
  const wallet = new FakeWallet();
  wallet.connected = '0x9999999999999999999999999999999999999999';
  const outcome = await runTicket(backend.update, deps(backend, wallet));
  assert.equal(outcome.outcome, 'wrong_account');
  assert.equal(backend.calls.length, 0);
  assert.equal(wallet.sent.length, 0);
});

test('the wallet is switched to the request chain first', async () => {
  const backend = new FakeBackend();
  const wallet = new FakeWallet();
  wallet.chain = 1;
  await runTicket(backend.update, deps(backend, wallet));
  assert.deepEqual(wallet.switched, [31337]);
});

test('declining in the wallet rejects the ticket; another wallet error does not', async () => {
  const declined = new FakeBackend();
  const wallet = new FakeWallet();
  wallet.fail = Object.assign(new Error('User rejected the request.'), { name: 'TransactionExecutionError', cause: { code: 4001 } });
  assert.equal((await runTicket(declined.update, deps(declined, wallet))).outcome, 'rejected_in_wallet');
  assert.ok(declined.calls.includes('reject:wallet_rejected'));

  const broken = new FakeBackend();
  const flaky = new FakeWallet();
  flaky.fail = new Error('internal JSON-RPC error');
  const outcome = await runTicket(broken.update, deps(broken, flaky));
  assert.equal(outcome.outcome, 'wallet_error');
  assert.ok(!broken.calls.some((call) => call.startsWith('reject')));
});

test('rejecting a later signature preserves the confirmed step and stops subsequent prompts', async () => {
  const original = baseTicket();
  const backend = new FakeBackend({
    ...original, stepCount: 3,
    transactionRequests: [...original.transactionRequests, { ...original.transactionRequests[0]!, stepIndex: 3 }],
  });
  const wallet = new FakeWallet();
  const sendTransaction = wallet.sendTransaction;
  let prompts = 0;
  wallet.sendTransaction = (parameters) => {
    if (++prompts === 2) return Promise.reject(Object.assign(new Error('User rejected'), { code: 4001 }));
    return sendTransaction(parameters);
  };
  assert.equal((await runTicket(backend.update, deps(backend, wallet))).outcome, 'rejected_in_wallet');
  assert.equal(prompts, 2);
  assert.equal(backend.ticket.executedSteps, 1);
  assert.equal(backend.steps[0]?.status, 'confirmed');
});

test('if the hash cannot be reported, it is kept, and running again reports it instead of sending twice', async () => {
  const backend = new FakeBackend();
  const wallet = new FakeWallet();
  const pending = memoryStore();
  backend.failReports = 99;
  const first = await runTicket(backend.update, { ...deps(backend, wallet, pending), reportAttempts: 3 });
  assert.equal(first.outcome, 'report_failed');
  assert.equal(wallet.sent.length, 1);
  assert.ok(pending.data.get(pendingKey('t1', 1)), 'the sent hash is kept');

  backend.failReports = 0; // back online, e.g. after a reload
  const second = await runTicket(backend.update, deps(backend, wallet, pending));
  assert.equal(second.outcome, 'succeeded');
  assert.equal(wallet.sent.length, 2, 'step 1 was not sent again: only step 2 was');
  assert.equal(pending.data.size, 0);
});

test('a step the backend already has is waited for, never sent again', async () => {
  const backend = new FakeBackend(baseTicket({ status: 'executing' }));
  const hash = `0x${'aa'.repeat(32)}` as Hex;
  backend.steps = [{ stepIndex: 1, txHash: hash, status: 'submitted', blockNumber: null, nonce: null, reasonCode: null }];
  const wallet = new FakeWallet();
  const running = runTicket(backend.update, deps(backend, wallet));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(wallet.sent.length, 0, 'waiting on the chain, not on the wallet');
  backend.confirmLater(1, hash);
  assert.equal((await running).outcome, 'succeeded');
  assert.equal(wallet.sent.length, 1, 'only step 2 was sent');
});

test('a reverted step ends the run as failed', async () => {
  const backend = new FakeBackend();
  const wallet = new FakeWallet();
  backend.chainAnswers.set(`0x${(1).toString(16).padStart(64, '0')}`, 'reverted');
  const outcome = await runTicket(backend.update, deps(backend, wallet));
  assert.equal(outcome.outcome, 'failed');
  assert.equal(outcome.outcome === 'failed' && outcome.ticket.reasonCode, 'tx_reverted');
  assert.equal(wallet.sent.length, 1);
});

test('a transaction the backend says is not this step stops the run', async () => {
  const backend = new FakeBackend();
  const wallet = new FakeWallet();
  backend.chainAnswers.set(`0x${(1).toString(16).padStart(64, '0')}`, 'not_for_ticket');
  assert.deepEqual(await runTicket(backend.update, deps(backend, wallet)), { outcome: 'not_for_ticket', stepIndex: 1 });
});

test('a refused approval sends nothing', async () => {
  const backend = new FakeBackend();
  const wallet = new FakeWallet();
  const start = { ...backend.update, ticket: { ...backend.ticket, intentHash: `0x${'cd'.repeat(32)}` as Hex } };
  const outcome = await runTicket(start, deps(backend, wallet));
  assert.deepEqual(outcome, { outcome: 'refused', code: 'intent_hash_mismatch' });
  assert.equal(wallet.sent.length, 0);
});

test('user rejection is recognised anywhere in the error cause chain', () => {
  assert.ok(isUserRejection({ name: 'UserRejectedRequestError' }));
  assert.ok(isUserRejection({ cause: { cause: { code: 4001 } } }));
  assert.ok(!isUserRejection(new Error('nope')));
  assert.ok(!isUserRejection(undefined));
});

test('an older notice about another hash does not end a new attempt', async () => {
  const backend = new FakeBackend(baseTicket({ status: 'approved' }));
  const wallet = new FakeWallet();
  const stale: TicketUpdate = { ...backend.update, notice: { stepIndex: 1, code: 'tx_not_for_ticket', txHash: `0x${'ee'.repeat(32)}` } };
  const outcome = await runTicket(stale, {
    ...deps(backend, wallet),
    // The client still holds the stale notice as its latest update when the new attempt starts waiting.
    waitFor: (predicate) => (predicate(stale) ? Promise.resolve(stale) : backend.waitFor(predicate)),
  });
  assert.equal(outcome.outcome, 'succeeded');
});
