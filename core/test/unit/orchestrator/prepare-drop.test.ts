import assert from 'node:assert/strict';
import test from 'node:test';

import { createOrchestrator } from '../../../src/orchestrator/index.js';
import { hashExecutionIntent } from '../../../src/simulator/index.js';
import { CONTEXT, Harness, RESOLVED, UNRESOLVED, reportFor } from './fakes.js';

function prepare(harness: Harness) {
  return createOrchestrator(harness.dependencies()).prepare(UNRESOLVED, CONTEXT);
}

test('failed step in prepare stops without dropping steps, preserves completed reports, and creates no handoff', async () => {
  const harness = new Harness();
  harness.runStep = (stepIndex) => {
    if (stepIndex < 2) return reportFor(stepIndex);
    const full = reportFor(3);
    return {
      ...full,
      outcome: { allSucceeded: false, failedStep: 2 },
      steps: [
        full.steps[0]!,
        { ...full.steps[1]!, status: 'reverted', reasonCode: 'not_enough_eth' },
        { ...full.steps[2]!, status: 'not_run', reasonCode: null, gasUsed: '0', estimatedGasCost: '0', maxGasCost: '0' },
      ],
    };
  };

  const { result, hostOnly } = await prepare(harness);
  assert.deepEqual(result, {
    status: 'simulation_failed',
    requestId: 'req-1',
    stage: 'simulate',
    stepIndex: 2,
    failedStep: 2,
    errorCode: null,
    retryable: false,
  });
  assert.equal(hostOnly.handoff, undefined, 'no ticket/handoff created when a step fails');
  assert.equal(hostOnly.steps.length, 2, 'completed step 1 and failed step 2 preserved');
  assert.equal(hostOnly.simulation?.steps.length, 3);
  assert.equal(hostOnly.simulation?.steps[0]?.status, 'success');
  assert.equal(hostOnly.simulation?.steps[1]?.status, 'reverted');
  assert.equal(hostOnly.simulation?.steps[2]?.status, 'not_run');
});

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
