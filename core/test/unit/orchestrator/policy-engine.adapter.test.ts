import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  createPolicyEngineAdapter,
  policyReasonCode,
  toPolicyTask,
  type PolicyDecisionRecord,
} from '../../../src/orchestrator/adapters/policy-engine.adapter.js';
import { createOrchestrator } from '../../../src/orchestrator/index.js';
import { parsePhoneBook, parseUserConfigurables } from '../../../src/policy/index.js';
import { ExecutionIntentSchema, hashExecutionIntent, type ExecutionIntent } from '../../../src/simulator/index.js';
import { CONTEXT, Harness, cut, reportFor } from './fakes.js';
import { dummyTransactionHistory } from '../policy/transaction-history.fixture.js';

const ACCOUNT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const FRIEND = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const BLOCKED = '0x3333333333333333333333333333333333333333';
const TOKEN = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const PRIVATE_NOTE = 'PRIVATE-NOTE scammer from the family group';
const ONE_ETH = 10n ** 18n;

const user = parseUserConfigurables({
  version: '1',
  supportedOperations: ['native_transfer', 'erc20_transfer'],
  allowedChains: [31337],
  maximumTransactionAmounts: [{ chainId: 31337, asset: 'native', amount: ONE_ETH.toString() }],
  maximumGasCosts: [{ chainId: 31337, amount: '30000' }],
  dailySpendingLimits: [],
  autopay: { enabled: false, maximumTransactionAmount: '0' },
});
const phoneBook = parsePhoneBook({ version: '1', blocked: [{ address: BLOCKED, reason: PRIVATE_NOTE }] });

function transferData(recipient: string, amount: bigint): string {
  return `0xa9059cbb${recipient.slice(2).toLowerCase().padStart(64, '0')}${amount.toString(16).padStart(64, '0')}`;
}

function intent(steps: Array<{ to: string; value?: bigint; token?: string }>, chainId = 31337): ExecutionIntent {
  return ExecutionIntentSchema.parse({
    version: '1',
    requestId: 'req-1',
    chainId,
    account: { type: 'eoa', address: ACCOUNT },
    steps: steps.map(({ to, value = 1n, token }) => (token
      ? { kind: 'erc20_transfer', to: token, value: '0', data: transferData(to, value) }
      : { kind: 'native_transfer', to, value: value.toString(), data: '0x' })),
  });
}

function adapter() {
  const records: PolicyDecisionRecord[] = [];
  return { engine: createPolicyEngineAdapter({ user, phoneBook, onDecision: (record) => records.push(record) }), records };
}

test('pre-batch passes the resolved account address to policy and history readers', async () => {
  // The legacy context key can differ; policy selection follows the resolved account.
  const context = { ...CONTEXT, userId: 'stable-user-42', walletId: 'legacy-wallet-id' };
  const calls: unknown[] = [];
  const limited = { ...user, dailySpendingLimits: [{ chainId: 31337, asset: 'native', amount: '10' }] };
  const engine = createPolicyEngineAdapter({
    getUserPolicy: (userId, walletAddress) => {
      calls.push(['wallet-policy', userId, walletAddress]);
      return limited;
    },
    getAcrossWalletLimits: (userId) => {
      calls.push(['user-policy', userId]);
      return {
        version: '1',
        dailyTransLimitAcrossWallets: [{ chainId: 31337, asset: 'native', amount: '10' }],
        monthlyTransLimitAcrossWallets: [],
      };
    },
    phoneBook,
    history: {
      sumSince: ({ userId, walletAddress }) => {
        calls.push(['wallet-history', userId, walletAddress]);
        return 0n;
      },
      sumAcrossWalletsSince: ({ userId }) => {
        calls.push(['user-history', userId]);
        return 0n;
      },
    },
  });
  assert.deepEqual(await engine.evaluatePreBatch!(intent([{ to: FRIEND, value: 1n }]), context), { allowed: true });
  assert.deepEqual(calls, [
    ['wallet-policy', context.userId, ACCOUNT.toLowerCase()],
    ['user-policy', context.userId],
    ['wallet-history', context.userId, ACCOUNT.toLowerCase()],
    ['user-history', context.userId],
  ]);
});

test('complete-prompt limit stops the orchestrator before the step loop', async () => {
  const harness = new Harness();
  const limited = { ...user, maximumPromptAmounts: [{ chainId: 31337, asset: 'native', amount: '5' }] };
  const engine = createPolicyEngineAdapter({ user: limited, phoneBook });
  const value = intent([{ to: FRIEND, value: 3n }, { to: FRIEND, value: 3n }]);
  harness.resolve = () => value;
  const run = await createOrchestrator({ ...harness.dependencies(), policyEngine: engine }).run(value, CONTEXT);
  assert.deepEqual(run.result, {
    status: 'pre_policy_denied', requestId: 'req-1', stage: 'pre_policy', stepIndex: null,
    reasonCode: 'prompt_amount_limit_exceeded',
    policyId: 1,
    message: 'Total amount in this prompt exceeds your configured limit.',
  });
  assert.equal(harness.count('open'), 0);
  assert.equal(harness.count('wallet'), 0);
});

test('a passing complete-prompt check continues through the step loop', async () => {
  const harness = new Harness();
  const limited = {
    ...user,
    maximumPromptAmounts: [{ chainId: 31337, asset: 'native', amount: '6' }],
    maximumGasCosts: [{ chainId: 31337, amount: '100000' }],
  };
  const records: PolicyDecisionRecord[] = [];
  const engine = createPolicyEngineAdapter({ user: limited, phoneBook, onDecision: (record) => records.push(record) });
  const value = intent([{ to: FRIEND, value: 3n }, { to: FRIEND, value: 3n }]);
  harness.resolve = () => value;
  harness.runStep = (n) => reportFor(n, { intentHash: hashExecutionIntent(value), account: value.account });

  const run = await createOrchestrator({ ...harness.dependencies(), policyEngine: engine }).run(value, CONTEXT);

  assert.equal(run.result.status, 'execution_succeeded');
  assert.deepEqual(records.filter((record) => record.stage === 'pre_policy').map((record) => record.stepIndex), [null, 1, 2]);
  assert.equal(harness.count('sim'), 2);
});

test('rolling 24-hour limit reads the shared dummy transaction table before simulation', async (t) => {
  const dummy = dummyTransactionHistory();
  t.after(() => dummy.close());
  const nowNs = 1_800_000_000_000_000_000n;
  dummy.insert({ id: 'previous', userId: CONTEXT.userId, walletAddress: ACCOUNT, chainId: 31337, asset: 'native', amount: '5', timestampNs: nowNs - 1n });
  const limited = { ...user, maximumPromptAmounts: [], dailySpendingLimits: [{ chainId: 31337, asset: 'native', amount: '10' }] };
  const engine = createPolicyEngineAdapter({ user: limited, phoneBook, history: dummy.history, nowNs: () => nowNs });
  const harness = new Harness();
  const value = intent([{ to: FRIEND, value: 3n }, { to: FRIEND, value: 3n }]);
  harness.resolve = () => value;
  const run = await createOrchestrator({ ...harness.dependencies(), policyEngine: engine }).run(value, CONTEXT);
  assert.equal(run.result.status, 'pre_policy_denied');
  assert.equal('reasonCode' in run.result ? run.result.reasonCode : '', 'daily_spending_limit_exceeded');
  assert.equal('message' in run.result ? run.result.message : '', 'Transactions in the past 24 hours plus this prompt exceed your configured limit.');
  assert.equal(harness.count('open'), 0);
});

test('rolling 30-day limit denies the complete prompt before any step is simulated', async (t) => {
  const dummy = dummyTransactionHistory();
  t.after(() => dummy.close());
  const nowNs = 1_800_000_000_000_000_000n;
  const dayNs = 86_400_000_000_000n;
  dummy.insert({ id: 'ten-days-ago', userId: CONTEXT.userId, walletAddress: ACCOUNT, chainId: 31337, asset: 'native', amount: '5', timestampNs: nowNs - 10n * dayNs });
  const limited = {
    ...user, maximumPromptAmounts: [], dailySpendingLimits: [],
    monthlySpendingLimits: [{ chainId: 31337, asset: 'native', amount: '10' }],
  };
  const engine = createPolicyEngineAdapter({ user: limited, phoneBook, history: dummy.history, nowNs: () => nowNs });
  const harness = new Harness();
  const value = intent([{ to: FRIEND, value: 3n }, { to: FRIEND, value: 3n }]);
  harness.resolve = () => value;

  const run = await createOrchestrator({ ...harness.dependencies(), policyEngine: engine }).run(value, CONTEXT);

  assert.deepEqual(run.result, {
    status: 'pre_policy_denied', requestId: 'req-1', stage: 'pre_policy',
    stepIndex: null, reasonCode: 'monthly_spending_limit_exceeded',
    policyId: 3,
    message: 'Transactions in the past 30 days plus this prompt exceed your configured limit.',
  });
  assert.equal(harness.count('open'), 0);
  assert.equal(harness.count('wallet'), 0);
});

test('maps steps to policy tasks, decoding ERC-20 recipient and amount', () => {
  const value = intent([{ to: FRIEND, value: 5n }, { to: FRIEND, value: 7n, token: TOKEN }]);
  assert.deepEqual(toPolicyTask(value, 1), {
    taskId: 'step-1',
    kind: 'native_transfer',
    chainId: 31337,
    account: value.account,
    recipient: FRIEND,
    asset: { kind: 'native' },
    amount: '5',
  });
  assert.deepEqual(toPolicyTask(value, 2), {
    taskId: 'step-2',
    kind: 'erc20_transfer',
    chainId: 31337,
    account: value.account,
    recipient: FRIEND.toLowerCase(),
    asset: { kind: 'erc20', token: TOKEN },
    amount: '7',
  });
});

test('pre-policy allows a valid step and checks only that step', async () => {
  const { engine, records } = adapter();
  const value = intent([{ to: FRIEND }, { to: BLOCKED }]);
  assert.deepEqual(await engine.evaluatePreSimulation({ stepIndex: 1, resolvedIntent: value }, CONTEXT), { allowed: true });
  assert.equal(records[0]?.stage, 'pre_policy');
  assert.equal(records[0]?.result.success, true);
});

test('a blocked recipient is denied with a code; the private note stays host-only', async () => {
  const { engine, records } = adapter();
  const decision = await engine.evaluatePreSimulation(
    { stepIndex: 2, resolvedIntent: intent([{ to: FRIEND }, { to: BLOCKED }]) },
    CONTEXT,
  );
  assert.deepEqual(decision, { allowed: false, reasonCode: 'recipient_blocked', message: 'The recipient is blocked by your policy settings.', policyId: 12 });
  assert.ok(!JSON.stringify(decision).includes('PRIVATE-NOTE'));
  assert.ok(records[0]?.result.reason.includes(PRIVATE_NOTE), 'the host still gets the full message');
});

test('preflight rejects a later blocked recipient before the batch can simulate', async () => {
  const { engine } = adapter();
  const decision = await engine.evaluatePreflight!(intent([{ to: FRIEND }, { to: BLOCKED }]), CONTEXT);
  assert.deepEqual(decision, { allowed: false, reasonCode: 'recipient_blocked',
    message: 'The recipient is blocked by your policy settings.', policyId: 12, stepIndex: 2 });
});

test('a blocked ERC-20 recipient is found through the calldata', async () => {
  const { engine } = adapter();
  const decision = await engine.evaluatePreSimulation(
    { stepIndex: 1, resolvedIntent: intent([{ to: BLOCKED, token: TOKEN }]) },
    CONTEXT,
  );
  assert.deepEqual(decision, { allowed: false, reasonCode: 'recipient_blocked', message: 'The recipient is blocked by your policy settings.', policyId: 12 });
});

test('user-approval findings are denied for now (fail closed)', async () => {
  const { engine } = adapter();
  const decision = await engine.evaluatePreSimulation(
    { stepIndex: 1, resolvedIntent: intent([{ to: FRIEND, value: ONE_ETH + 1n }]) },
    CONTEXT,
  );
  assert.deepEqual(decision, { allowed: false, reasonCode: 'transaction_limit_exceeded', message: 'The transaction amount exceeds your configured per-transaction limit.', policyId: 13 });
});

test('a chain that is not enabled is denied', async () => {
  const { engine } = adapter();
  const decision = await engine.evaluatePreSimulation(
    { stepIndex: 1, resolvedIntent: intent([{ to: FRIEND }], 1) },
    CONTEXT,
  );
  assert.deepEqual(decision, { allowed: false, reasonCode: 'unsupported_chain', message: 'This chain is not enabled.', policyId: 8 });
});

test('post-policy checks the cumulative report against the gas limit', async () => {
  const { engine } = adapter();
  const value = intent([{ to: FRIEND }, { to: FRIEND }]);
  const input = (maximum: string) => ({
    stepIndex: 2,
    resolvedIntent: value,
    cumulativeIntent: cut(value, 2),
    report: reportFor(2, { gas: { estimated: '21000', maximum } }),
  });
  assert.deepEqual(await engine.evaluatePostSimulation(input('30000'), CONTEXT), { allowed: true });
  assert.deepEqual(
    await engine.evaluatePostSimulation(input('30001'), CONTEXT),
    { allowed: false, reasonCode: 'gas_limit_exceeded', message: 'The simulated maximum gas cost exceeds your configured limit.', policyId: 14 },
  );
});

test('post-policy denial includes the message in the final result and each failure', async () => {
  const harness = new Harness();
  const value = intent([{ to: FRIEND }]);
  harness.resolve = () => value;
  harness.runStep = () => reportFor(1, {
    intentHash: hashExecutionIntent(value),
    account: value.account,
    gas: { estimated: '21000', maximum: '21000' },
  });
  const engine = createPolicyEngineAdapter({
    user: { ...user, maximumGasCosts: [{ chainId: 31337, amount: '1' }] },
    phoneBook,
  });

  const { result } = await createOrchestrator({ ...harness.dependencies(), policyEngine: engine }).run(value, CONTEXT);

  assert.deepEqual(result, {
    status: 'post_policy_denied', requestId: 'req-1', stage: 'post_policy', stepIndex: 1,
    reasonCode: 'gas_limit_exceeded',
    policyId: 14,
    message: 'The simulated maximum gas cost exceeds your configured limit.',
    failures: [{
      stepIndex: 1, reasonCode: 'gas_limit_exceeded',
      policyId: 14,
      message: 'The simulated maximum gas cost exceeds your configured limit.',
    }],
  });
});

test('reason strings reduce to a stable code', () => {
  assert.equal(policyReasonCode('[step-1] RECIPIENT_BLOCKED: The recipient is blocked: x'), 'recipient_blocked');
  assert.equal(policyReasonCode('GAS_LIMIT_EXCEEDED: too much'), 'gas_limit_exceeded');
  assert.equal(policyReasonCode('something went wrong'), 'policy_denied');
  assert.equal(policyReasonCode(undefined), 'policy_denied');
});

test('the orchestrator stops at the blocked step without leaking the note', async () => {
  const harness = new Harness();
  const value = intent([{ to: FRIEND }, { to: BLOCKED }, { to: FRIEND }]);
  harness.resolve = () => structuredClone(value);
  harness.runStep = (n) => reportFor(n, { intentHash: hashExecutionIntent(value), account: value.account });
  const { engine } = adapter();
  const orchestrator = createOrchestrator({ ...harness.dependencies(), policyEngine: engine });

  const { result } = await orchestrator.run({ requestId: 'req-1', chainId: 31337 }, CONTEXT);

  assert.deepEqual(result, {
    status: 'pre_policy_denied', requestId: 'req-1', stage: 'pre_policy', stepIndex: 2, reasonCode: 'recipient_blocked',
    policyId: 12,
    message: 'The recipient is blocked by your policy settings.',
  });
  assert.deepEqual(harness.calls.filter((call) => call.startsWith('sim:')), []);
  assert.equal(harness.count('approval'), 0);
  const visible = [JSON.stringify(result), ...harness.logLines].join('\n');
  assert.ok(!visible.includes('PRIVATE-NOTE'));
});
