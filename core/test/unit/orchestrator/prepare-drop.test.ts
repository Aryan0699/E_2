import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createOrchestrator, type OrchestratorRun } from '../../../src/orchestrator/index.js';
import {
  ExecutionIntentSchema,
  SimulatorError,
  hashExecutionIntent,
  type ExecutionIntent,
  type SimulationReport,
} from '../../../src/simulator/index.js';
import { CONTEXT, Harness, SECRETS, SECRET_ACCOUNT, cut, reportFor } from './fakes.js';
import { createPolicyEngineAdapter } from '../../../src/orchestrator/adapters/policy-engine.adapter.js';
import { parseUserConfigurables } from '../../../src/policy/index.js';

/** Three distinct steps, so the fake chain can fail a particular one whatever position it ends up in. */
const RECIPIENTS = [
  '0x1000000000000000000000000000000000000001',
  '0x2000000000000000000000000000000000000002',
  '0x3000000000000000000000000000000000000003',
];
const VALUES = ['111', '222', '333'];

function proposal(withNonces = false): ExecutionIntent {
  return ExecutionIntentSchema.parse({
    version: '1',
    requestId: 'req-1',
    chainId: 31337,
    account: { type: 'eoa', address: SECRET_ACCOUNT },
    steps: RECIPIENTS.map((to, offset) => ({
      kind: 'native_transfer',
      to,
      value: VALUES[offset],
      data: '0x',
      ...(withNonces ? { nonce: String(5 + offset) } : {}),
    })),
  });
}

/**
 * A chain on which the steps whose value is in `failing` revert (not_enough_eth). Reports describe the intent the
 * session was opened with, so they stay correct when a reduced request is simulated again.
 */
function setup(failing: string[], options: { withNonces?: boolean } = {}) {
  const harness = new Harness();
  const intent = proposal(options.withNonces);
  harness.resolve = () => structuredClone(intent);
  harness.runStep = (n): SimulationReport => {
    const opened = harness.openedWith.at(-1)!;
    const base = reportFor(n, { intentHash: hashExecutionIntent(cut(opened, n)) });
    if (!failing.includes(opened.steps[n - 1]!.value)) return base;
    return {
      ...base,
      outcome: { allSucceeded: false, failedStep: n },
      steps: base.steps.map((step) => (step.index === n ? { ...step, status: 'reverted' as const, reasonCode: 'not_enough_eth' } : step)),
    };
  };
  const prepare = (): Promise<OrchestratorRun> =>
    createOrchestrator({ ...harness.dependencies() }).prepare({ ...intent }, CONTEXT);
  return { harness, intent, prepare };
}

test('a step that fails in simulation is removed and the rest are checked again from scratch', async () => {
  const { harness, intent, prepare } = setup(['222']);
  const { result, hostOnly } = await prepare();

  assert.equal(result.status, 'awaiting_signature');
  if (result.status !== 'awaiting_signature') return;
  assert.equal(result.stepCount, 2);
  assert.deepEqual(result.droppedSteps, [{ stepIndex: 2, reasonCode: 'not_enough_eth' }]);
  assert.deepEqual(result.simulation.steps.map((step) => step.stepIndex), [1, 3], 'the model sees its own numbering');

  // Second pass: a fresh fork for the 2 remaining steps, and every check again.
  assert.deepEqual(harness.openedWith.map((opened) => opened.steps.length), [3, 2]);
  assert.equal(harness.count('close'), 2);
  assert.equal(harness.count('access'), 2 + 2, 'access ran for steps 1-2 of the first pass, then both remaining');
  assert.equal(harness.count('post'), 1, 'only the final successful candidate gets a batch gas check');

  const reduced = { ...intent, steps: [intent.steps[0]!, intent.steps[2]!] };
  const handoff = hostOnly.handoff;
  assert.ok(handoff);
  assert.equal(handoff.intentHash, hashExecutionIntent(reduced), 'the user approves the reduced request');
  assert.deepEqual(handoff.transactionRequests.map((request) => [request.stepIndex, request.to]), [
    [1, RECIPIENTS[0]],
    [2, RECIPIENTS[2]],
  ]);
  assert.deepEqual(handoff.plan, {
    originalStepCount: 3,
    keptSteps: [1, 3],
    droppedSteps: [{
      stepIndex: 2,
      kind: 'native_transfer',
      reasonCode: 'not_enough_eth',
      to: RECIPIENTS[1],
      value: VALUES[1],
      data: '0x',
      simulated: { status: 'reverted', gasUsed: '21000', gasCost: '21000' },
    }],
  });
  assert.equal(hostOnly.droppedSteps?.[0]?.report?.outcome.failedStep, 2, 'the failing report is kept for the record');
  assert.equal(hostOnly.steps.length, 2, 'the step record is the final pass');
  assert.equal(hostOnly.simulation?.steps.length, 2);
});

test('failures are removed one at a time until every remaining step passes', async () => {
  const { harness, prepare } = setup(['111', '333']);
  const { result, hostOnly } = await prepare();
  assert.equal(result.status, 'awaiting_signature');
  if (result.status !== 'awaiting_signature') return;
  assert.deepEqual(result.droppedSteps.map((step) => step.stepIndex), [1, 3]);
  assert.deepEqual(hostOnly.handoff?.plan.keptSteps, [2]);
  assert.deepEqual(harness.openedWith.map((opened) => opened.steps.length), [3, 2, 1]);
});

test('the real gas policy checks only the final surviving batch, at the exact configured boundary', async () => {
  for (const [maximum, status] of [['42000', 'awaiting_signature'], ['41999', 'post_policy_denied']] as const) {
    const { harness, prepare } = setup(['222']);
    const engine = createPolicyEngineAdapter({ user: parseUserConfigurables({
      version: '1', supportedOperations: ['native_transfer'], allowedChains: [31337],
      maximumTransactionAmounts: [], maximumGasCosts: [{ chainId: 31337, amount: maximum }],
      dailySpendingLimits: [], autopay: { enabled: false, maximumTransactionAmount: '0' },
    }) });
    harness.post = (input) => engine.evaluatePostSimulation(input, CONTEXT);
    const { result, hostOnly } = await prepare();
    assert.equal(result.status, status);
    assert.equal(harness.postInputs.length, 1);
    assert.equal(harness.postInputs[0]?.report.gas.maximum, '42000');
    assert.equal(harness.postInputs[0]?.resolvedIntent.steps.length, 2);
    if (status === 'post_policy_denied') assert.equal(hostOnly.handoff, undefined);
  }
});

test('an individual recipient policy denial is excluded and aggregate amount limits use the surviving subset', async () => {
  const { harness, intent } = setup([]);
  const policy = parseUserConfigurables({ version: '1', supportedOperations: ['native_transfer'], allowedChains: [31337],
    maximumTransactionAmounts: [], maximumPromptAmounts: [{ chainId: 31337, asset: 'native', amount: '444' }],
    maximumGasCosts: [{ chainId: 31337, amount: '50000' }], dailySpendingLimits: [], autopay: { enabled: false, maximumTransactionAmount: '0' } });
  const engine = createPolicyEngineAdapter({ user: policy, phoneBook: { version: '1', blocked: [{ address: RECIPIENTS[1]!, reason: 'blocked' }] } });
  harness.pre = (input) => engine.evaluatePreSimulation(input, CONTEXT);
  harness.post = (input) => engine.evaluatePostSimulation(input, CONTEXT);
  const dependencies = harness.dependencies();
  const { result, hostOnly } = await createOrchestrator({ ...dependencies,
    policyEngine: { ...dependencies.policyEngine, evaluatePreBatch: engine.evaluatePreBatch! },
  }).prepare(intent, CONTEXT);
  assert.equal(result.status, 'awaiting_signature');
  assert.deepEqual(hostOnly.handoff?.plan.keptSteps, [1, 3]);
  assert.equal(hostOnly.handoff?.plan.droppedSteps[0]?.reasonCode, 'recipient_blocked');
  assert.equal(hostOnly.handoff?.plan.droppedSteps[0]?.simulated, null);
  assert.equal(hostOnly.preBatchPolicy?.allowed, true);
});

test('an aggregate amount denial does not silently trim valid transactions to fit the limit', async () => {
  const { harness, intent } = setup([]);
  const dependencies = harness.dependencies();
  const { result, hostOnly } = await createOrchestrator({ ...dependencies, policyEngine: { ...dependencies.policyEngine,
    evaluatePreBatch: async (candidate) => {
      assert.equal(candidate.steps.length, 3);
      return { allowed: false, reasonCode: 'prompt_amount_limit_exceeded' };
    },
  } }).prepare(intent, CONTEXT);
  assert.equal(result.status, 'pre_policy_denied');
  assert.equal(hostOnly.handoff, undefined);
  assert.equal(hostOnly.droppedSteps, undefined);
  assert.equal(harness.count('sim'), 3);
});

test('a chain/account-wide denial is not treated as an individual exclusion', async () => {
  const { harness, prepare } = setup([]);
  harness.pre = () => ({ allowed: false, reasonCode: 'unsupported_chain' });
  const { result, hostOnly } = await prepare();
  assert.equal(result.status, 'pre_policy_denied');
  assert.equal(hostOnly.droppedSteps, undefined);
  assert.equal(harness.count('sim'), 0);
});

test('when every step fails, nothing is handed off and the failure keeps the original numbering', async () => {
  const { prepare } = setup(['111', '222', '333']);
  const { result, hostOnly } = await prepare();
  assert.deepEqual(result, {
    status: 'simulation_failed', requestId: 'req-1', stage: 'simulate', stepIndex: 3, failedStep: 3, errorCode: null, retryable: false,
  });
  assert.equal(hostOnly.handoff, undefined);
  assert.deepEqual(hostOnly.droppedSteps?.map((step) => step.stepIndex), [1, 2]);
});

test('a policy deny is never worked around by dropping the step', async () => {
  const { harness, prepare } = setup([]);
  harness.post = () => ({ allowed: false, reasonCode: 'limit' });
  const { result } = await prepare();
  assert.deepEqual(result, {
    status: 'post_policy_denied', requestId: 'req-1', stage: 'post_policy', stepIndex: 3, reasonCode: 'limit',
    failures: [{ stepIndex: 3, reasonCode: 'limit' }],
  });
  assert.equal(harness.openedWith.length, 1);
});

test('a deny on the second pass names the original step', async () => {
  const { harness, prepare } = setup(['222']);
  harness.post = (input) => (input.resolvedIntent.steps.length === 2 && input.stepIndex === 2
    ? { allowed: false, reasonCode: 'limit' }
    : { allowed: true });
  const { result } = await prepare();
  assert.equal(result.status, 'post_policy_denied');
  assert.equal('stepIndex' in result && result.stepIndex, 3, 'reduced step 2 is original step 3');
  assert.deepEqual(
    result.status === 'post_policy_denied' && result.failures,
    [{ stepIndex: 3, reasonCode: 'limit' }],
    'the collected failures use the original numbers too',
  );
});

test('a simulator error is not a step failure: nothing is dropped', async () => {
  const { harness, prepare } = setup([]);
  harness.runStep = () => { throw new SimulatorError('RPC_UNAVAILABLE', 'rpc', 'down'); };
  const { result } = await prepare();
  assert.equal(result.status, 'simulation_failed');
  assert.equal(result.status === 'simulation_failed' && result.errorCode, 'RPC_UNAVAILABLE');
  assert.equal(harness.openedWith.length, 1);
});

test('a request with pinned nonces is not reduced (the nonces must stay consecutive)', async () => {
  const { harness, prepare } = setup(['222'], { withNonces: true });
  const { result } = await prepare();
  assert.equal(result.status, 'simulation_failed');
  assert.equal(result.status === 'simulation_failed' && result.failedStep, 2);
  assert.equal(harness.openedWith.length, 1);
});

test('run() never drops steps: a server-signed request stays all or nothing', async () => {
  const { harness, intent } = setup(['222']);
  const { result } = await createOrchestrator(harness.dependencies()).run({ ...intent }, CONTEXT);
  assert.equal(result.status, 'simulation_failed');
  assert.equal(result.status === 'simulation_failed' && result.failedStep, 2);
  assert.equal(harness.count('approval'), 0);
  assert.equal(harness.openedWith.length, 1);
});

test('dropping is traced, and nothing private reaches the result or the logs', async () => {
  const { harness, prepare } = setup(['222']);
  const { result } = await prepare();
  const dropped = harness.logs().find((line) => line['msg'] === 'step dropped');
  assert.deepEqual(
    [dropped?.['stepIndex'], dropped?.['reasonCode'], dropped?.['remainingSteps']],
    [2, 'not_enough_eth', 2],
  );
  // The removed step's recipient and amount are for the user's screen (host only), never the model.
  const visible = [JSON.stringify(result), ...harness.logLines].join('\n').toLowerCase();
  for (const secret of [...SECRETS, ...RECIPIENTS]) assert.ok(!visible.includes(secret.toLowerCase()), secret);
});
