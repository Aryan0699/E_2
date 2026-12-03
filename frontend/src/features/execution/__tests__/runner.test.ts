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
    recoverStep: async () => { throw new Error('The runner does not recover manually reported hashes'); },
    getTicket: async () => this.#ok(),
    claimStep: async (_id, stepIndex) => {
      this.calls.push(`claim:${stepIndex}`);
      if (this.ticket.status === 'expired') return { ok: false, code: 'ticket_expired', retryable: false };
      if (this.steps.some((s) => s.stepIndex === stepIndex && (s.status === 'claiming' || s.status === 'signing' || s.status === 'submitted'))) {
        return { ok: false, code: 'step_already_submitted', retryable: false };
      }
      this.steps = [...this.steps, { stepIndex, txHash: null, status: 'claiming', blockNumber: null, nonce: null, reasonCode: null, attemptId: `attempt-${stepIndex}` }];
      this.ticket = { ...this.ticket, status: 'executing' };
      return this.#ok();
    },
    authorizeWallet: async (_id, stepIndex, attemptId) => {
      const step = this.steps.find((s) => s.stepIndex === stepIndex && s.attemptId === attemptId);
      if (!step || step.status !== 'claiming') return { ok: false, code: 'conflict', retryable: false };
      this.steps = this.steps.map((s) => s === step ? { ...s, status: 'signing' } : s);
      return this.#ok();
    },
    releaseClaim: async (_id, stepIndex, _attemptId, walletRejected) => {
      this.calls.push(`release:${stepIndex}`);
      this.steps = this.steps.filter((s) => !(s.stepIndex === stepIndex && (s.status === 'claiming' || s.status === 'signing')));
      if (walletRejected) {
        this.steps.push({ stepIndex, txHash: null, status: 'skipped', blockNumber: null, nonce: null, reasonCode: 'wallet_rejected' });
        if (this.steps.length === this.ticket.stepCount && this.steps.every((step) => step.status === 'skipped')) this.ticket = { ...this.ticket, status: 'rejected' };
      }
      return this.#ok();
    },
    submitStep: async (_id, stepIndex, txHash) => {
      this.calls.push(`submit:${stepIndex}:${txHash}`);
      if (this.failReports > 0) {
        this.failReports -= 1;
        throw new ExecutionApiNetworkError(new Error('offline'));
      }
      if (stepIndex !== this.ticket.transactionRequests.find((request) => !this.steps.some((step) => step.stepIndex === request.stepIndex && ['submitted','confirmed','skipped','reverted'].includes(step.status)))?.stepIndex) return { ok: false, code: 'step_out_of_order', retryable: false };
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
      this.steps = this.steps.map((s) => s.stepIndex === stepIndex ? { ...s, txHash: null, status: 'signing' } : s);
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
  preflight?: (parameters: SendParameters) => Promise<void>;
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
  return { api: backend.api, wallet, pending, sleep: async () => undefined };
}

test('a confirmed approval resumes the swap from persisted API state without a view subscription', async () => {
  const ticket = baseTicket();
  const backend = new FakeBackend({ ...ticket, transactionRequests: ticket.transactionRequests.map((request, i) => ({ ...request, ...(i === 1 ? { dependsOn: [1] } : {}) })) });
  const wallet = new FakeWallet();
  const firstHash = `0x${'1'.padStart(64, '0')}` as Hex;
  backend.chainAnswers.set(firstHash, 'pending');
  let polls = 0;
  // No view or event subscription exists. Only the backend knows when the receipt confirms.
  const outcome = await runTicket(backend.update, { ...deps(backend, wallet), sleep: async (ms) => {
    assert.equal(ms, 1000);
    assert.equal(wallet.sent.length, 1, 'the swap prompt is withheld while approval is pending');
    polls++;
    if (polls === 2) backend.confirmLater(1, firstHash);
  } });
  assert.equal(polls, 2);
  assert.equal(wallet.sent.length, 2);
  assert.equal(outcome.outcome, 'succeeded');
  assert.equal(backend.calls.filter((call) => call === 'claim:1').length, 1, 'the approval is not replayed');
});

test('an expired approval-dependent batch stops waiting without replaying approval or prompting for the swap', async () => {
  const ticket = baseTicket({ status: 'executing', expiresAt: Date.now() - 1 });
  const backend = new FakeBackend({ ...ticket, transactionRequests: ticket.transactionRequests.map((request, i) => ({ ...request, ...(i === 1 ? { dependsOn: [1] } : {}) })) });
  backend.steps.push({ stepIndex: 1, status: 'submitted', txHash: `0x${'1'.repeat(64)}`, blockNumber: null, nonce: null, reasonCode: null });
  const wallet = new FakeWallet();
  const result = await runTicket(backend.update, { ...deps(backend, wallet), sleep: async () => { throw new Error('Expired quotes must not keep polling'); } });
  assert.equal(result.outcome, 'refused');
  if (result.outcome === 'refused') assert.equal(result.code, 'ticket_expired');
  assert.equal(wallet.sent.length, 0);
});

test('approves, then sends every step unchanged, one at a time, until succeeded', async () => {
  const backend = new FakeBackend();
  const wallet = new FakeWallet();
  const outcome = await runTicket(backend.update, deps(backend, wallet));
  assert.equal(outcome.outcome, 'succeeded');
  assert.deepEqual(backend.calls.map((call) => call.split(':').slice(0, 2).join(':')), ['claim:1', 'submit:1', 'claim:2', 'submit:2']);
  assert.deepEqual(wallet.sent.map((p) => [p.to, p.value, p.nonce]), [
    ['0x2222222222222222222222222222222222222222', 100n, undefined],
    ['0x3333333333333333333333333333333333333333', 200n, 7],
  ]);
  assert.equal(wallet.sent[0]?.account, '0x1111111111111111111111111111111111111111');
});

test('leaving review still reports an open wallet response and never prompts for the next step', async () => {
  const backend = new FakeBackend();
  const wallet = new FakeWallet();
  const review = new AbortController();
  const send = wallet.sendTransaction;
  wallet.sendTransaction = async (params) => {
    review.abort();
    return send(params);
  };
  const outcome = await runTicket(backend.update, { ...deps(backend, wallet), reviewSignal: review.signal });
  assert.equal(outcome.outcome, 'paused');
  assert.equal(wallet.sent.length, 1);
  assert.ok(backend.calls.some((call) => call.startsWith('submit:1:')));
  assert.ok(!backend.calls.includes('claim:2'));
});

test('hash acknowledgements continue without ever waiting for receipt events', async () => {
  const backend = new FakeBackend();
  const wallet = new FakeWallet();
  for (const n of [1,2]) backend.chainAnswers.set(`0x${n.toString(16).padStart(64,'0')}`, 'pending');
  const outcome = await runTicket(backend.update, { ...deps(backend, wallet), sleep: async () => { throw new Error('Independent transfers must not wait for receipts'); } });
  assert.equal(outcome.outcome, 'submitted');
  assert.equal(wallet.sent.length, 2);
  assert.equal(backend.steps.filter((step) => step.status === 'submitted').length, 2);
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

test('declining skips individual items; an ambiguous wallet error preserves its claim', async () => {
  const declined = new FakeBackend();
  const wallet = new FakeWallet();
  wallet.fail = Object.assign(new Error('User rejected the request.'), { name: 'TransactionExecutionError', cause: { code: 4001 } });
  assert.equal((await runTicket(declined.update, deps(declined, wallet))).outcome, 'refused');
  assert.equal(declined.steps.filter((step) => step.status === 'skipped').length, 2);
  assert.ok(!declined.calls.some((call) => call.startsWith('reject:')));

  const broken = new FakeBackend();
  const flaky = new FakeWallet();
  flaky.fail = new Error('internal JSON-RPC error');
  const outcome = await runTicket(broken.update, deps(broken, flaky));
  assert.equal(outcome.outcome, 'uncertain_broadcast');
  assert.ok(!broken.calls.some((call) => call.startsWith('reject')));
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

test('a submitted step is never sent again and does not delay the next wallet prompt', async () => {
  const backend = new FakeBackend(baseTicket({ status: 'executing' }));
  const hash = `0x${'aa'.repeat(32)}` as Hex;
  backend.steps = [{ stepIndex: 1, txHash: hash, status: 'submitted', blockNumber: null, nonce: null, reasonCode: null }];
  const wallet = new FakeWallet();
  const running = runTicket(backend.update, deps(backend, wallet));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(wallet.sent.length, 1, 'step 2 opens without waiting for step 1');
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
  assert.deepEqual(await runTicket(backend.update, deps(backend, wallet)), { outcome: 'uncertain_broadcast', stepIndex: 1 });
});

test('a refused claim sends nothing', async () => {
  const backend = new FakeBackend(baseTicket({ status: 'expired' }));
  const wallet = new FakeWallet();
  const outcome = await runTicket(backend.update, deps(backend, wallet));
  assert.equal(outcome.outcome, 'refused');
  assert.equal(outcome.outcome === 'refused' && outcome.code, 'expired');
  assert.equal(wallet.sent.length, 0);
});

test('a failed live preflight releases the claim before wallet send', async () => {
  const backend = new FakeBackend();
  const wallet = new FakeWallet();
  wallet.preflight = async () => {
    throw new Error('insufficient funds');
  };
  const outcome = await runTicket(backend.update, deps(backend, wallet));
  assert.equal(outcome.outcome, 'preflight_failed');
  assert.equal(wallet.sent.length, 0);
  assert.deepEqual(backend.calls, ['claim:1', 'release:1']);
  assert.equal(backend.steps.length, 0);
});

test('an interrupted wallet response returns uncertain_broadcast and never auto-resends', async () => {
  const backend = new FakeBackend();
  const wallet = new FakeWallet();
  wallet.sendTransaction = async () => {
    throw new Error('RPC timeout');
  };
  const first = await runTicket(backend.update, deps(backend, wallet));
  assert.equal(first.outcome, 'uncertain_broadcast');
  assert.equal(backend.steps.find((s) => s.stepIndex === 1)?.status, 'signing');
  // Re-running on reload sees 'signing' and refuses to re-send.
  const second = await runTicket(backend.update, deps(backend, wallet));
  assert.equal(second.outcome, 'uncertain_broadcast');
});

test('a stale attempt refused at authorization never invokes the wallet', async () => {
  const backend = new FakeBackend();
  const wallet = new FakeWallet();
  const runner = deps(backend, wallet);
  const outcome = await runTicket(backend.update, {
    ...runner,
    api: {
      ...runner.api,
      authorizeWallet: async () => ({ ok: false, code: 'conflict', retryable: true }),
    },
  });
  assert.equal(outcome.outcome, 'refused');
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
  });
  assert.equal(outcome.outcome, 'succeeded');
});


test('rejecting the middle transaction still opens the last one without waiting for receipts', async () => {
  const ticket = baseTicket();
  const requests = ticket.transactionRequests.map((request) => {
    const withoutNonce = { ...request };
    delete withoutNonce.nonce;
    return withoutNonce;
  });
  const backend = new FakeBackend({ ...ticket, stepCount: 3, transactionRequests: [...requests, { ...requests[0]!, stepIndex: 3 }] });
  const wallet = new FakeWallet();
  const send = wallet.sendTransaction;
  let prompts = 0;
  wallet.sendTransaction = async (params) => {
    prompts++;
    if (prompts === 2) throw { code: 4001 };
    return send(params);
  };
  for (const n of [1,2]) backend.chainAnswers.set(`0x${n.toString(16).padStart(64,'0')}`, 'pending');
  const outcome = await runTicket(backend.update, { ...deps(backend, wallet), sleep: async () => { throw new Error('Independent transfers must not wait for receipts'); } });
  assert.equal(outcome.outcome, 'submitted');
  assert.equal(prompts, 3);
  assert.deepEqual(backend.steps.map((step) => [step.stepIndex, step.status]), [[1,'submitted'],[2,'skipped'],[3,'submitted']]);
});

test('confirmed wallet invocation failure releases the signing claim back to prepared instead of locking the wallet', async () => {
  const backend = new FakeBackend(baseTicket());
  const wallet = new FakeWallet();
  let sendAttempts = 0;
  wallet.sendTransaction = async () => {
    sendAttempts += 1;
    if (sendAttempts === 1) throw Object.assign(new Error('Wallet disconnected'), { name: 'ConnectorNotConnectedError' });
    return `0x${'ab'.repeat(32)}`;
  };
  const first = await runTicket(backend.update, deps(backend, wallet));
  assert.equal(first.outcome, 'wallet_invocation_failed');
  assert.equal(backend.steps.find((s) => s.stepIndex === 1), undefined);

  // Subsequent run succeeds cleanly because the claim was released.
  const second = await runTicket(backend.update, deps(backend, wallet));
  assert.equal(second.outcome, 'succeeded');
});

test('a failed release is reported as a locked request, not as a released wallet invocation', async () => {
  const backend = new FakeBackend(baseTicket());
  const wallet = new FakeWallet();
  wallet.sendTransaction = async () => { throw Object.assign(new Error('Wallet disconnected'), { name: 'ConnectorNotConnectedError' }); };
  const baseDeps = deps(backend, wallet);
  const outcome = await runTicket(backend.update, {
    ...baseDeps,
    api: { ...baseDeps.api, releaseClaim: async () => ({ ok: false, code: 'conflict', retryable: true }) },
  });
  assert.deepEqual(outcome, { outcome: 'refused', code: 'conflict' });
  assert.equal(backend.steps.find((step) => step.stepIndex === 1)?.status, 'signing');
});

test('wallet_request_pending propagates blockingClaim to the runner outcome for UI recovery', async () => {
  const backend = new FakeBackend(baseTicket());
  const blockingClaim = {
    ticketId: 'other-ticket',
    stepIndex: 1,
    attemptId: 'attempt-old',
    status: 'signing' as const,
    chainId: 1,
    walletAddress: '0x1111111111111111111111111111111111111111',
    createdAt: 1_700_000_000_000,
  };
  const wallet = new FakeWallet();
  const baseDeps = deps(backend, wallet);
  const api = {
    ...baseDeps.api,
    claimStep: async () => ({ ok: false as const, code: 'wallet_request_pending', retryable: false, blockingClaim }),
  };
  const outcome = await runTicket(backend.update, { ...baseDeps, api });
  assert.equal(outcome.outcome, 'refused');
  if (outcome.outcome === 'refused') {
    assert.equal(outcome.code, 'wallet_request_pending');
    assert.deepEqual(outcome.blockingClaim, blockingClaim);
  }
});
