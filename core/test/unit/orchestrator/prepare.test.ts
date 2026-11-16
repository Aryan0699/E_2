import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createOrchestrator, type OrchestratorRun } from '../../../src/orchestrator/index.js';
import { SimulatorError, hashExecutionIntent } from '../../../src/simulator/index.js';
import {
  CONTEXT,
  Harness,
  RESOLVED,
  SECRETS,
  SECRET_ACCOUNT,
  SECRET_AMOUNT,
  SECRET_ERROR,
  SECRET_RECIPIENT,
  UNRESOLVED,
  WRONG_HASH,
  reportFor,
} from './fakes.js';

function prepare(harness: Harness): Promise<OrchestratorRun> {
  return createOrchestrator(harness.dependencies()).prepare(UNRESOLVED, CONTEXT);
}

const STEP = (n: number) => [`access:${n}`, `pre:${n}`, `access_done:${n}`, `pre_done:${n}`];

test('prepare runs every check, closes the fork, and stops before approval and wallet', async () => {
  const harness = new Harness();
  const { result } = await prepare(harness);

  assert.deepEqual(result, {
    status: 'awaiting_signature',
    requestId: 'req-1',
    stage: 'handoff',
    ticketId: 'run-1',
    stepCount: 3,
    droppedSteps: [],
    simulation: {
      allSucceeded: true,
      failedStep: null,
      balanceChangesExplained: true,
      notices: ['recipient_is_contract'],
      steps: [1, 2, 3].map((stepIndex) => ({
        stepIndex,
        kind: 'native_transfer',
        status: 'success',
        reasonCode: null,
      })),
    },
  });
  assert.deepEqual(harness.calls, [
    'resolve',
    ...STEP(1), 'open', 'sim:1', 'post:1', 'post_done:1',
    ...STEP(2), 'sim:2', 'post:2', 'post_done:2',
    ...STEP(3), 'sim:3', 'post:3', 'post_done:3',
    'close',
  ]);
  assert.equal(harness.count('approval'), 0);
  assert.equal(harness.count('wallet'), 0);
});

test('the host-only handoff holds the full intent hash and one unsigned request per step', async () => {
  const harness = new Harness();
  const { hostOnly } = await prepare(harness);

  const handoff = hostOnly.handoff;
  assert.ok(handoff);
  assert.equal(handoff.intentHash, hashExecutionIntent(RESOLVED));
  assert.equal(hostOnly.fullIntentHash, handoff.intentHash);
  assert.equal(handoff.chainId, RESOLVED.chainId);
  assert.deepEqual(handoff.account, RESOLVED.account);
  assert.deepEqual(handoff.transactionRequests, [1, 2, 3].map((stepIndex) => ({
    stepIndex,
    chainId: 31337,
    from: SECRET_ACCOUNT,
    to: SECRET_RECIPIENT,
    value: SECRET_AMOUNT,
    data: '0x',
  })));
  assert.ok(Object.isFrozen(handoff) && Object.isFrozen(handoff.transactionRequests[0]), 'handoff is frozen');
  assert.ok(hostOnly.simulation, 'the per-step summary is still recorded');
});

test('a stop before handoff gives the same result as run() and no handoff', async () => {
  const setups: Array<(h: Harness) => void> = [
    (h) => { h.access = () => ({ allowed: false, reasonCode: 'blocked' }); },
    (h) => { h.post = (i) => (i.stepIndex === 2 ? { allowed: false, reasonCode: 'limit' } : { allowed: true }); },
    (h) => { h.runStep = (n) => reportFor(n, { intentHash: WRONG_HASH }); },
    (h) => { h.resolve = () => { throw new Error(SECRET_ERROR); }; },
    (h) => { h.runStep = () => { throw new SimulatorError('RPC_UNAVAILABLE', 'rpc', SECRET_ERROR); }; },
  ];
  for (const [index, setup] of setups.entries()) {
    const viaPrepare = new Harness();
    setup(viaPrepare);
    const viaRun = new Harness();
    setup(viaRun);
    const prepared = await prepare(viaPrepare);
    const ran = await createOrchestrator(viaRun.dependencies()).run(UNRESOLVED, CONTEXT);
    assert.deepEqual(prepared.result, ran.result, `scenario ${index}`);
    assert.equal(prepared.hostOnly.handoff, undefined, `scenario ${index}`);
  }
});

test('no private value reaches the prepare result or the logs', async () => {
  const scenarios: Array<(h: Harness) => void> = [
    () => undefined,
    (h) => { h.post = () => ({ allowed: false, reasonCode: `blocked ${SECRET_ERROR}` }); },
    (h) => { h.runStep = () => { throw new SimulatorError('RPC_UNAVAILABLE', 'rpc', SECRET_ERROR); }; },
  ];
  for (const [index, setup] of scenarios.entries()) {
    const harness = new Harness();
    setup(harness);
    const { result } = await prepare(harness);
    const visible = [JSON.stringify(result), ...harness.logLines].join('\n').toLowerCase();
    for (const secret of SECRETS) assert.ok(!visible.includes(secret.toLowerCase()), `scenario ${index} leaked ${secret}`);
  }
});

test('the digest passes only known values and safe codes to the model', async () => {
  const harness = new Harness();
  harness.runStep = (n) => {
    const report = reportFor(n, { notices: [`see ${SECRET_RECIPIENT}`, 'recipient_is_contract'] });
    const steps = report.steps.map((step) => ({ ...step, kind: 'something_new' as 'native_transfer' }));
    return { ...report, steps };
  };
  const { result } = await prepare(harness);
  assert.equal(result.status, 'awaiting_signature');
  if (result.status !== 'awaiting_signature') return;
  assert.deepEqual(result.simulation.notices, ['invalid_reason_code', 'recipient_is_contract']);
  assert.ok(result.simulation.steps.every((step) => step.kind === 'unknown'));
});

test('the trace shows a handoff stage and no approval or execute stage', async () => {
  const harness = new Harness();
  await prepare(harness);
  const stages = harness.logs().filter((line) => line['msg'] === 'stage finished').map((line) => line['stage']);
  assert.equal(stages.at(-1), 'handoff');
  assert.ok(!stages.includes('approval') && !stages.includes('execute'));
  const finished = harness.logs().find((line) => line['msg'] === 'run finished');
  assert.equal(finished?.['status'], 'awaiting_signature');
});
