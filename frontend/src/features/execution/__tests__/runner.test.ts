import assert from 'node:assert/strict';
import { test } from 'vitest';
import { ExecutionApiNetworkError, type ExecutionApi } from '../api';
import { runTicket, pendingKey, isUserRejection, type PendingHashStore, type WalletPort } from '../runner';
import { executionController } from '../controller';
import type { ApiResult, Hex, StepRecord, Ticket, TicketUpdate } from '../types';

const account = '0x1111111111111111111111111111111111111111';
const hash = (n: number): Hex => `0x${n.toString(16).padStart(64, '0')}`;
let fixtureId = 0;
function fixture() {
  let ticket: Ticket = { id: `runner-${++fixtureId}`, requestId: 'r', status: 'awaiting_approval', intentHash: hash(99), chainId: 1,
    account: { type: 'eoa', address: account }, stepCount: 3, executedSteps: 0, reasonCode: null, simulation: null, plan: null,
    createdAt: 0, updatedAt: 0, expiresAt: Date.now() + 60000,
    transactionRequests: [1, 2, 3].map((stepIndex) => ({ stepIndex, chainId: 1, from: account, to: account, value: String(stepIndex), data: '0x' })) };
  let steps: StepRecord[] = [];
  const sent: number[] = [];
  const calls: string[] = [];
  const rejected = new Set<number>();
  const memory = new Map<string, string>();
  const pending: PendingHashStore = { get: (key) => memory.get(key) ?? null, set: (key, value) => { memory.set(key, value); }, remove: (key) => { memory.delete(key); } };
  const ok = (): ApiResult => ({ ok: true, ticket, steps: [...steps] });
  let claimsLost = 0;
  let reportsLost = 0;
  let walletError: unknown;
  let firstWallet: (() => Promise<Hex>) | undefined;
  const requestIds: string[] = [];
  const api: ExecutionApi = {
    getTicket: async () => ok(), approve: async () => { throw new Error('No separate approval'); }, headers: () => ({}),
    claimWallet: async (_id, stepIndex, requestId) => {
      calls.push(`claim:${stepIndex}`); requestIds.push(requestId);
      ticket = { ...ticket, status: 'approved' };
      if (!steps.some((step) => step.stepIndex === stepIndex)) steps.push({ stepIndex, status: 'awaiting_wallet', txHash: null, blockNumber: null, nonce: null, reasonCode: null });
      if (claimsLost-- > 0) throw new ExecutionApiNetworkError(new Error('lost claim response'));
      return { ...ok(), claimId: `claim-${stepIndex}` } as ApiResult;
    },
    submitStep: async (_id, stepIndex, txHash, claimId) => {
      calls.push(`submit:${stepIndex}`);
      assert.equal(claimId, `claim-${stepIndex}`);
      steps = steps.map((step) => step.stepIndex === stepIndex ? { ...step, status: 'submitted', txHash } : step);
      ticket = { ...ticket, status: 'executing' };
      if (reportsLost-- > 0) throw new ExecutionApiNetworkError(new Error('lost submit response'));
      return ok();
    },
    finishWallet: async (_id, stepIndex, claimId, action) => {
      calls.push(`${action}:${stepIndex}`); assert.equal(claimId, `claim-${stepIndex}`);
      steps = steps.map((step) => step.stepIndex === stepIndex ? { ...step, status: action === 'skip' ? 'skipped' : 'prepared' } : step);
      return ok();
    },
    reject: async () => { throw new Error('Individual rejection must not reject ticket'); },
  };
  const wallet: WalletPort = { account: () => account, chainId: () => 1, switchChain: async () => {},
    sendTransaction: async (parameters) => {
      const n = Number(parameters.value); sent.push(n);
      if (walletError) throw walletError;
      if (rejected.has(n)) throw { code: 4001 };
      return firstWallet && n === 1 ? firstWallet() : hash(n);
    } };
  const deps = { api, wallet, pending, waitFor: async (): Promise<TicketUpdate> => { throw new Error('Must not wait for receipt'); }, sleep: async () => {} };
  return { deps, api, wallet, pending, sent, calls, rejected, requestIds,
    get update(): TicketUpdate { return { ticket, steps }; },
    set claimsLost(n: number) { claimsLost = n; }, set reportsLost(n: number) { reportsLost = n; },
    set walletError(error: unknown) { walletError = error; }, set firstWallet(fn: () => Promise<Hex>) { firstWallet = fn; },
    addStep(step: StepRecord) { steps.push(step); } };
}

test('opens all prompts after hash acknowledgement while all earlier receipts are pending', async () => {
  const f = fixture();
  const outcome = await runTicket(f.update, f.deps);
  assert.equal(outcome.outcome, 'submitted');
  assert.deepEqual(f.sent, [1, 2, 3]);
  assert.deepEqual(f.calls, ['claim:1', 'submit:1', 'claim:2', 'submit:2', 'claim:3', 'submit:3']);
  assert.equal(f.update.ticket.executedSteps, 0);
});

for (const rejectedStep of [1, 2, 3]) test(`wallet rejection of item ${rejectedStep} only skips that item`, async () => {
  const f = fixture(); f.rejected.add(rejectedStep);
  assert.equal((await runTicket(f.update, f.deps)).outcome, 'submitted');
  assert.deepEqual(f.sent, [1, 2, 3]);
  assert.equal(f.update.steps.find((step) => step.stepIndex === rejectedStep)?.status, 'skipped');
  assert.equal(f.update.steps.filter((step) => step.status === 'submitted').length, 2);
});

test('lost claim responses reuse one request ID before opening the wallet', async () => {
  const f = fixture(); f.claimsLost = 1;
  await runTicket(f.update, f.deps);
  assert.equal(f.requestIds[0], f.requestIds[1]);
  assert.deepEqual(f.sent, [1, 2, 3]);
});

test('lost submit acknowledgement reports the same hash without sending it twice', async () => {
  const f = fixture(); f.reportsLost = 1;
  await runTicket(f.update, f.deps);
  assert.deepEqual(f.sent, [1, 2, 3]);
  assert.equal(f.calls.filter((call) => call === 'submit:1').length, 2);
});

test('existing submitted items are skipped without receipt waits', async () => {
  const f = fixture();
  f.addStep({ stepIndex: 1, status: 'submitted', txHash: hash(1), blockNumber: null, nonce: null, reasonCode: null });
  await runTicket(f.update, f.deps);
  assert.deepEqual(f.sent, [2, 3]);
});

test('saved hashes are reported using their saved claim instead of opening another prompt', async () => {
  const f = fixture();
  f.addStep({ stepIndex: 1, status: 'awaiting_wallet', txHash: null, blockNumber: null, nonce: null, reasonCode: null });
  f.pending.set(pendingKey(f.update.ticket.id, 1), hash(1));
  f.pending.set(`${pendingKey(f.update.ticket.id, 1)}:claim`, 'claim-1');
  await runTicket(f.update, f.deps);
  assert.deepEqual(f.sent, [2, 3]);
});

test('an outstanding claim blocks a competing view without opening the wallet', async () => {
  const f = fixture();
  f.addStep({ stepIndex: 1, status: 'awaiting_wallet', txHash: null, blockNumber: null, nonce: null, reasonCode: null });
  assert.equal((await runTicket(f.update, f.deps)).outcome, 'refused');
  assert.deepEqual(f.sent, []);
});

test('uncertain wallet errors keep the claim and stop future prompts', async () => {
  const f = fixture(); f.walletError = new Error('Disconnected after wallet request');
  assert.equal((await runTicket(f.update, f.deps)).outcome, 'wallet_error');
  assert.equal(f.update.steps[0]?.status, 'awaiting_wallet');
  assert.deepEqual(f.sent, [1]);
  assert.ok(!f.calls.includes('release:1'));
});

test('chain-switch failure releases the pre-send claim', async () => {
  const f = fixture(); f.wallet.chainId = () => 2; f.wallet.switchChain = async () => { throw new Error('wrong chain'); };
  assert.equal((await runTicket(f.update, f.deps)).outcome, 'wallet_error');
  assert.equal(f.update.steps[0]?.status, 'prepared');
  assert.deepEqual(f.sent, []);
});

test('Chat and Activity share one running promise even while MetaMask is unanswered', async () => {
  const f = fixture();
  let finish!: (hash: Hex) => void;
  f.firstWallet = () => new Promise((resolve) => { finish = resolve; });
  const first = executionController.run(f.update, f.deps);
  const second = executionController.run(f.update, f.deps);
  assert.equal(first, second);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(f.sent, [1]);
  assert.equal(executionController.get(f.update.ticket.id).busy, true);
  finish(hash(1));
  await first;
  assert.deepEqual(f.sent, [1, 2, 3]);
  assert.equal(executionController.get(f.update.ticket.id).busy, false);
});

test('recognizes nested user rejection codes', () => {
  assert.equal(isUserRejection({ cause: { code: 4001 } }), true);
  assert.equal(isUserRejection({ code: -32000 }), false);
});

test('known local wallet validation errors release the claim so another attempt can start', async () => {
  const f = fixture();
  f.walletError = { name: 'TransactionExecutionError', cause: { name: 'ConnectorNotConnectedError' } };
  assert.equal((await runTicket(f.update, f.deps)).outcome, 'wallet_error');
  assert.equal(f.update.steps[0]?.status, 'prepared');
  assert.ok(f.calls.includes('release:1'));
  assert.ok(!f.calls.includes('submit:1'));
  f.walletError = undefined;
  assert.equal((await runTicket(f.update, f.deps)).outcome, 'submitted');
});

test('a different ticket holding the wallet claim is surfaced without starting another prompt', async () => {
  const f = fixture();
  f.api.claimWallet = async () => ({ ok: false, code: 'wallet_request_pending', retryable: false, blockingTicket: { ticketId: 'old-ticket', stepIndex: 2 } });
  const outcome = await runTicket(f.update, f.deps);
  assert.equal(outcome.outcome, 'refused');
  if (outcome.outcome === 'refused') assert.deepEqual(outcome.blockingTicket, { ticketId: 'old-ticket', stepIndex: 2 });
  assert.deepEqual(f.sent, []);
});
