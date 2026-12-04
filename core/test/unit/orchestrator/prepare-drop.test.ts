import assert from 'node:assert/strict';
import test from 'node:test';

import { createOrchestrator } from '../../../src/orchestrator/index.js';
import { hashExecutionIntent, SimulatorError } from '../../../src/simulator/index.js';
import { CONTEXT, Harness, RESOLVED, UNRESOLVED, reportFor, partialFixture } from './fakes.js';

function prepare(harness: Harness) {
  return createOrchestrator(harness.dependencies()).prepare(UNRESOLVED, CONTEXT);
}

test('rejects stale report from another request/intent (mutated intent)', async () => {
  const harness = new Harness();
  const mutatedHash = hashExecutionIntent({ ...RESOLVED, requestId: 'req-other' });
  harness.runStep = (stepIndex) => reportFor(stepIndex, { intentHash: mutatedHash });

  const { result } = await prepare(harness);
  assert.deepEqual(result, {
    status: 'integrity_failed',
    requestId: 'req-1',
    stage: 'simulate',
    stepIndex: 1,
    check: 'report_hash',
  });
});

test('rejects report with incorrect or reordered step index', async () => {
  const harness = new Harness();
  harness.runStep = (stepIndex) => {
    const report = reportFor(stepIndex);
    if (stepIndex === 2) {
      return {
        ...report,
        steps: [
          { ...report.steps[0]!, index: 2 },
          { ...report.steps[1]!, index: 1 },
        ],
      };
    }
    return report;
  };

  const { result } = await prepare(harness);
  assert.deepEqual(result, {
    status: 'integrity_failed',
    requestId: 'req-1',
    stage: 'simulate',
    stepIndex: 2,
    check: 'report_hash',
  });
});

test('rejects cross-session report substitution', async () => {
  const harness = new Harness();
  const baseDeps = harness.dependencies();
  const orchestrator = createOrchestrator({
    ...baseDeps,
    simulator: {
      openSession: async (intent) => {
        const sess = await baseDeps.simulator.openSession(intent);
        return {
          ...sess,
          sessionId: 'sess-expected',
          runStep: async (stepIndex) => reportFor(stepIndex, { sessionId: 'sess-other' }),
        };
      },
    },
  });

  const { result } = await orchestrator.prepare(UNRESOLVED, CONTEXT);
  assert.deepEqual(result, {
    status: 'integrity_failed',
    requestId: 'req-1',
    stage: 'simulate',
    stepIndex: 1,
    check: 'report_hash',
  });
});


test('individual pre-policy denials preserve original positions and final aggregate policy checks the survivors', async () => {
  const harness = new Harness();
  const intent = { ...RESOLVED, steps: RESOLVED.steps.map((step, index) => ({ ...step, value: String(111 * (index + 1)) })) };
  harness.resolve = () => intent;
  harness.pre = (input) => input.resolvedIntent.steps[input.stepIndex - 1]!.value === '222'
    ? { allowed: false, reasonCode: 'transaction_limit_exceeded' }
    : { allowed: true, intentHash: hashExecutionIntent(input.resolvedIntent) };
  const deps = harness.dependencies();
  const aggregate: string[][] = [];
  const orchestrator = createOrchestrator({ ...deps, policyEngine: { ...deps.policyEngine,
    evaluatePreBatch: async (candidate) => { aggregate.push(candidate.steps.map((step) => step.value)); return { allowed: true }; },
  } });
  const result = await orchestrator.prepare(UNRESOLVED, CONTEXT);
  assert.equal(result.result.status, 'awaiting_signature');
  assert.deepEqual(result.hostOnly.handoff?.plan.keptSteps, [1,3]);
  assert.deepEqual(result.hostOnly.handoff?.plan.droppedSteps.map(({stepIndex,reasonCode}) => ({stepIndex,reasonCode})),
    [{stepIndex: 2, reasonCode: 'transaction_limit_exceeded'}]);
  assert.deepEqual(aggregate, [['111','333']]);
});

test('an aggregate denial still blocks the surviving candidate after individual exclusions', async () => {
  const harness = new Harness();
  let denied = false;
  harness.pre = (input) => !denied && input.stepIndex === 2
    ? (denied = true, { allowed: false, reasonCode: 'transaction_limit_exceeded' })
    : { allowed: true, intentHash: hashExecutionIntent(input.resolvedIntent) };
  const deps = harness.dependencies();
  const result = await createOrchestrator({ ...deps, policyEngine: { ...deps.policyEngine,
    evaluatePreBatch: async () => ({ allowed: false, reasonCode: 'daily_spending_limit_exceeded' }),
  } }).prepare(UNRESOLVED, CONTEXT);
  assert.equal(result.result.status, 'pre_policy_denied');
  assert.equal('reasonCode' in result.result && result.result.reasonCode, 'daily_spending_limit_exceeded');
  assert.equal(result.hostOnly.handoff, undefined);
});

test('a blocked recipient is excluded while independent transfers remain eligible', async () => {
  const harness = new Harness();
  const steps = [1, 2, 3].map((n) => ({ ...RESOLVED.steps[0]!, value: String(n * 111) }));
  harness.resolve = () => ({ ...RESOLVED, steps });
  harness.pre = ({ resolvedIntent, stepIndex }) => resolvedIntent.steps[stepIndex - 1]?.value === '222'
    ? { allowed: false, reasonCode: 'recipient_blocked' }
    : { allowed: true, intentHash: hashExecutionIntent(resolvedIntent) };
  const deps = harness.dependencies();
  const result = await createOrchestrator({ ...deps, policyEngine: { ...deps.policyEngine,
    evaluatePreflight: async () => ({ allowed: false, reasonCode: 'recipient_blocked', stepIndex: 2 }),
  } }).prepare(UNRESOLVED, CONTEXT);
  assert.equal(result.result.status, 'awaiting_signature');
  assert.deepEqual(result.hostOnly.handoff?.plan.keptSteps, [1, 3]);
  assert.deepEqual(result.hostOnly.handoff?.plan.droppedSteps.map(({ stepIndex, reasonCode }) => ({ stepIndex, reasonCode })),
    [{ stepIndex: 2, reasonCode: 'recipient_blocked' }]);
  assert.deepEqual(result.hostOnly.handoff?.transactionRequests.map((request) => request.value), ['111', '333']);
});


test('the reported four-item batch keeps successful self and external transfers after removing failures 1 and 3', async () => {
  const steps = [1,2,3,4].map((n) => ({ ...RESOLVED.steps[0]!, value: String(111 * n),
    to: n === 2 ? RESOLVED.account.address : RESOLVED.steps[0]!.to }));
  const { harness, intent } = partialFixture(steps, [1,3]);
  const { result, hostOnly } = await createOrchestrator(harness.dependencies()).prepare(intent, CONTEXT);
  assert.equal(result.status, 'awaiting_signature');
  if (result.status !== 'awaiting_signature') return;
  assert.deepEqual(result.droppedSteps, [{stepIndex:1,reasonCode:'not_enough_eth'},{stepIndex:3,reasonCode:'not_enough_eth'}]);
  assert.deepEqual(result.simulation.steps.map((step) => step.stepIndex), [2,4]);
  assert.deepEqual(hostOnly.handoff?.plan.keptSteps, [2,4]);
  assert.deepEqual(hostOnly.handoff?.transactionRequests.map((request) => request.value), ['222','444']);
  assert.equal(hostOnly.handoff?.transactionRequests[0]?.to, intent.account.address);
  assert.deepEqual(harness.openedWith.map((candidate) => candidate.steps.length), [4,3,2]);
  assert.equal(harness.count('close'), 3);
  assert.equal(harness.count('post'), 1);
  assert.deepEqual(result.originalOutcomes?.map((step) => [step.step,step.status,step.reasonCode,step.executableStep]),
    [[1,'rejected','not_enough_eth',null],[2,'success',null,1],[3,'rejected','not_enough_eth',null],[4,'success',null,2]]);
  assert.equal(hostOnly.steps.length, 2);
  assert.equal(hostOnly.simulation?.steps.length, 2);
  assert.ok(hostOnly.droppedSteps?.every((step) => step.report && step.simulated?.status === 'rejected'));
  assert.ok(hostOnly.handoff?.plan.droppedSteps.every((step) => !('report' in step)));
});

test('token and arbitrary contract calls can survive a preceding excluded native transfer', async () => {
  const tokenData = '0xa9059cbb' + '0'.repeat(24) + RESOLVED.account.address.slice(2) + '0'.repeat(63) + '1';
  const { harness, intent } = partialFixture([
    { ...RESOLVED.steps[0]!, value: '111' },
    { kind: 'erc20_transfer', to: RESOLVED.steps[0]!.to, value: '0', data: tokenData },
    { kind: 'contract_call', to: RESOLVED.steps[0]!.to, value: '0', data: '0x12345678' },
  ], [1]);
  const { result, hostOnly } = await createOrchestrator(harness.dependencies()).prepare(intent, CONTEXT);
  assert.equal(result.status, 'awaiting_signature');
  assert.deepEqual(hostOnly.handoff?.plan.keptSteps, [2,3]);
  assert.deepEqual(hostOnly.handoff?.transactionRequests.map((request) => request.data), [tokenData,'0x12345678']);
});

test('all failing transactions retain their original failure reasons and create no ticket', async () => {
  const { harness, intent } = partialFixture(RESOLVED.steps.map((step,index) => ({...step,value:String(111*(index+1))})), [1,2,3]);
  const { result, hostOnly } = await createOrchestrator(harness.dependencies()).prepare(intent, CONTEXT);
  assert.equal(result.status, 'simulation_failed');
  assert.equal('failedStep' in result && result.failedStep, 3);
  assert.deepEqual(result.originalOutcomes?.map((item) => [item.step,item.reasonCode,item.executableStep]),
    [[1,'not_enough_eth',null],[2,'not_enough_eth',null],[3,'not_enough_eth',null]]);
  assert.equal(hostOnly.handoff, undefined);
});

test('pinned nonces and simulator infrastructure errors never trigger selective removal', async () => {
  const pinned = partialFixture(RESOLVED.steps.map((step,index) => ({...step,nonce:String(index+1)})), [1]);
  const blocked = await createOrchestrator(pinned.harness.dependencies()).prepare(pinned.intent, CONTEXT);
  assert.equal(blocked.result.status, 'simulation_failed');
  assert.equal(pinned.harness.openedWith.length, 1);
  assert.deepEqual(blocked.hostOnly.droppedSteps, []);
  const broken = partialFixture(RESOLVED.steps, []);
  broken.harness.runStep = () => { throw new SimulatorError('SIMULATION_TIMEOUT', 'execution', 'test timeout'); };
  const failed = await createOrchestrator(broken.harness.dependencies()).prepare(broken.intent, CONTEXT);
  assert.equal(failed.result.status, 'simulation_failed');
  assert.equal('errorCode' in failed.result && failed.result.errorCode, 'SIMULATION_TIMEOUT');
  assert.deepEqual(failed.hostOnly.droppedSteps, []);
});

test('access failures after an exclusion are not removed and use original numbering', async () => {
  const { harness, intent } = partialFixture(RESOLVED.steps.map((step,index) => ({...step,value:String(111*(index+1))})), [1]);
  harness.access = (input) => input.resolvedIntent.steps[input.stepIndex-1]?.value === '333'
    ? {allowed:false,reasonCode:'access_blocked'} : {allowed:true};
  const { result, hostOnly } = await createOrchestrator(harness.dependencies()).prepare(intent, CONTEXT);
  assert.equal(result.status, 'access_denied');
  assert.equal('stepIndex' in result && result.stepIndex, 3);
  assert.deepEqual(hostOnly.droppedSteps?.map((step) => step.stepIndex), [1]);
  assert.equal(hostOnly.handoff, undefined);
});

test('batch post-policy denial on the surviving candidate maps back to its original final item', async () => {
  const { harness, intent } = partialFixture(RESOLVED.steps.map((step,index) => ({...step,value:String(111*(index+1))})), [1]);
  harness.post = () => ({allowed:false,reasonCode:'gas_limit_exceeded'});
  const { result, hostOnly } = await createOrchestrator(harness.dependencies()).prepare(intent, CONTEXT);
  assert.equal(result.status, 'post_policy_denied');
  assert.equal('stepIndex' in result && result.stepIndex, 3);
  assert.equal('failures' in result && result.failures[0]?.stepIndex, 3);
  assert.equal(harness.count('post'), 1);
  assert.equal(hostOnly.handoff, undefined);
});
