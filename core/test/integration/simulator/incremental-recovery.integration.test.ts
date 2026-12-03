import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ExecutionIntentSchema, hashExecutionIntent, type ExecutionIntent } from '../../../src/domain/execution-intent.js';
import { createOrchestrator } from '../../../src/orchestrator/index.js';
import type { SessionSimulatorPort, SimulationSessionPort } from '../../../src/orchestrator/orchestrator.types.js';
import { createSimulatorContainer, type SimulatorContainer } from '../../../src/simulator/simulator.service.js';
import { CONTEXT, Harness } from '../../unit/orchestrator/fakes.js';
import { testConfig, testLogger } from '../../helpers.js';
import { ANVIL_BIN, RUN_SIMULATOR_E2E, freePort, startSourceChain } from './anvil.helpers.js';

// Anvil's first default account: funded with 10000 ETH on the source chain.
const ACCOUNT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForPidExit(pid: number, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return !isPidAlive(pid);
}

async function withRealContainer<T>(
  overrides: Record<string, string>,
  run: (container: SimulatorContainer) => Promise<T>,
): Promise<T> {
  const source = await startSourceChain();
  const port = await freePort();
  const config = testConfig({
    SIMULATOR_ENABLED: 'true',
    SIMULATOR_FORK_URL: source.rpcUrl,
    SIMULATOR_CHAIN_ID: '31337',
    SIMULATOR_PORT: String(port),
    SIMULATOR_ANVIL_BIN: ANVIL_BIN,
    SIMULATOR_MAX_SESSIONS: '4',
    ...overrides,
  });
  const container = await createSimulatorContainer(config, testLogger(config));
  try {
    return await run(container);
  } finally {
    await container.close();
    await source.stop();
  }
}

interface ObservedRequestMetrics {
  readonly forks: Array<{ pid: number; port: number }>;
  runStepCalls: number;
  rewindCalls: number;
  closed: boolean;
}

function observeSessions(sessions: SessionSimulatorPort) {
  const byRequest = new Map<string, ObservedRequestMetrics>();
  const port: SessionSimulatorPort = {
    async openSession(intent: ExecutionIntent): Promise<SimulationSessionPort> {
      const inner = await sessions.openSession(intent);
      const entry = byRequest.get(intent.requestId) ?? { forks: [], runStepCalls: 0, rewindCalls: 0, closed: false };
      if (inner.fork?.pid !== undefined) {
        entry.forks.push({ pid: inner.fork.pid, port: inner.fork.port });
      }
      byRequest.set(intent.requestId, entry);
      return {
        get stepCount() { return inner.stepCount; },
        get sessionId() { return inner.sessionId; },
        get fork() { return inner.fork; },
        async runStep(stepIndex, rollbackFailure, retain) {
          entry.runStepCalls += 1;
          return inner.runStep(stepIndex, rollbackFailure, retain);
        },
        ...(inner.rewindTo ? {
          async rewindTo(prefixLength: number, nextIntent: ExecutionIntent) {
            entry.rewindCalls += 1;
            return inner.rewindTo!(prefixLength, nextIntent);
          },
        } : {}),
        async close() {
          entry.closed = true;
          return inner.close();
        },
      };
    },
  };
  return { port, byRequest };
}

test('real Anvil concurrent incremental snapshot recovery uses distinct PIDs/ports, preserves prefix, and cleans up', {
  skip: !RUN_SIMULATOR_E2E,
  timeout: 60_000,
}, async () => {
  await withRealContainer({}, async (container) => {
    const observer = observeSessions(container.sessions);

    const intent1 = ExecutionIntentSchema.parse({
      version: '1',
      requestId: 'req-live-1',
      chainId: 31337,
      account: { type: 'eoa', address: ACCOUNT },
      steps: [
        { kind: 'native_transfer', to: '0x2000000000000000000000000000000000000002', value: '1000', data: '0x' },
        { kind: 'native_transfer', to: '0x3000000000000000000000000000000000000003', value: '1000000000000000000000000', data: '0x' },
        { kind: 'native_transfer', to: '0x4000000000000000000000000000000000000004', value: '2000', data: '0x', dependsOn: [2] },
        { kind: 'native_transfer', to: '0x5000000000000000000000000000000000000005', value: '3000', data: '0x' },
      ],
    });
    const intent2 = ExecutionIntentSchema.parse({
      version: '1',
      requestId: 'req-live-2',
      chainId: 31337,
      account: { type: 'eoa', address: ACCOUNT },
      steps: [
        { kind: 'native_transfer', to: '0x6000000000000000000000000000000000000006', value: '4000', data: '0x' },
        { kind: 'native_transfer', to: '0x7000000000000000000000000000000000000007', value: '1000000000000000000000000', data: '0x' },
        { kind: 'native_transfer', to: '0x8000000000000000000000000000000000000008', value: '5000', data: '0x' },
      ],
    });

    const runPrepare = (intent: ExecutionIntent) => {
      const h = new Harness();
      h.resolve = () => intent;
      const deps = h.dependencies();
      return createOrchestrator({ ...deps, simulator: observer.port }).prepare(intent, CONTEXT);
    };

    const [r1, r2] = await Promise.all([runPrepare(intent1), runPrepare(intent2)]);

    assert.equal(r1.result.status, 'awaiting_signature');
    assert.equal(r2.result.status, 'awaiting_signature');
    assert.equal(r1.result.stepCount, 2);
    assert.equal(r2.result.stepCount, 2);

    const m1 = observer.byRequest.get('req-live-1')!;
    const m2 = observer.byRequest.get('req-live-2')!;
    assert.equal(m1.forks.length, 1);
    assert.equal(m2.forks.length, 1);
    assert.notEqual(m1.forks[0]!.pid, m2.forks[0]!.pid);
    assert.notEqual(m1.forks[0]!.port, m2.forks[0]!.port);

    // No successful-prefix re-execution:
    // intent1: step1 (ok), step2 (fail) -> rewindTo(1) -> step2' (step4, ok) = 3 runStepCalls, 1 rewind
    // intent2: step1 (ok), step2 (fail) -> rewindTo(1) -> step2' (step3, ok) = 3 runStepCalls, 1 rewind
    assert.equal(m1.runStepCalls, 3);
    assert.equal(m1.rewindCalls, 1);
    assert.equal(m2.runStepCalls, 3);
    assert.equal(m2.rewindCalls, 1);

    // Final report hash consistency against surviving subset.
    const sub1 = ExecutionIntentSchema.parse({ ...intent1, steps: [intent1.steps[0]!, { ...intent1.steps[3]! }] });
    const sub2 = ExecutionIntentSchema.parse({ ...intent2, steps: [intent2.steps[0]!, intent2.steps[2]!] });
    assert.equal(r1.hostOnly.handoff?.intentHash, hashExecutionIntent(sub1));
    assert.equal(r1.hostOnly.executableReports?.at(-1)?.intentHash, hashExecutionIntent(sub1));
    assert.equal(r2.hostOnly.handoff?.intentHash, hashExecutionIntent(sub2));
    assert.equal(r2.hostOnly.executableReports?.at(-1)?.intentHash, hashExecutionIntent(sub2));
    assert.notEqual(r1.hostOnly.steps[0]?.report?.sessionId, r2.hostOnly.steps[0]?.report?.sessionId);

    // OS-level process termination verified.
    assert.equal(m1.closed && m2.closed, true);
    assert.equal(container.sessionStatus().activeSessions, 0);
    assert.equal(await waitForPidExit(m1.forks[0]!.pid), true);
    assert.equal(await waitForPidExit(m2.forks[0]!.pid), true);

    console.info(JSON.stringify({
      test: 'concurrent_incremental_recovery',
      req1: { pid: m1.forks[0]!.pid, port: m1.forks[0]!.port, runStepCalls: m1.runStepCalls, rewindCalls: m1.rewindCalls },
      req2: { pid: m2.forks[0]!.pid, port: m2.forks[0]!.port, runStepCalls: m2.runStepCalls, rewindCalls: m2.rewindCalls },
    }));
  });
});

test('real Anvil subprocess terminates cleanly on post-policy failure and timeout cancellation', {
  skip: !RUN_SIMULATOR_E2E,
  timeout: 60_000,
}, async () => {
  await withRealContainer({}, async (container) => {
    const observer = observeSessions(container.sessions);
    const intent = ExecutionIntentSchema.parse({
      version: '1',
      requestId: 'req-live-fail',
      chainId: 31337,
      account: { type: 'eoa', address: ACCOUNT },
      steps: [
        { kind: 'native_transfer', to: '0x2000000000000000000000000000000000000002', value: '1000', data: '0x' },
      ],
    });
    const h = new Harness();
    h.resolve = () => intent;
    const deps = h.dependencies();
    const res = await createOrchestrator({
      ...deps,
      simulator: observer.port,
      policyEngine: {
        ...deps.policyEngine,
        evaluatePostSimulation: async () => ({ allowed: false, reasonCode: 'gas_limit_exceeded', policyId: 1 }),
      },
    }).prepare(intent, CONTEXT);

    assert.equal(res.result.status, 'post_policy_denied');
    const m = observer.byRequest.get('req-live-fail')!;
    assert.equal(m.closed, true);
    assert.equal(await waitForPidExit(m.forks[0]!.pid), true);
    assert.equal(container.sessionStatus().activeSessions, 0);
  });

  // Timeout / cancellation path
  await withRealContainer({ SIMULATOR_TIMEOUT_MS: '50' }, async (container) => {
    const observer = observeSessions(container.sessions);
    const intent = ExecutionIntentSchema.parse({
      version: '1',
      requestId: 'req-live-timeout',
      chainId: 31337,
      account: { type: 'eoa', address: ACCOUNT },
      steps: [
        { kind: 'native_transfer', to: '0x2000000000000000000000000000000000000002', value: '1000', data: '0x' },
        { kind: 'native_transfer', to: '0x3000000000000000000000000000000000000003', value: '2000', data: '0x' },
      ],
    });
    const h = new Harness();
    h.resolve = () => intent;
    const deps = h.dependencies();
    const res = await createOrchestrator({ ...deps, simulator: observer.port }).prepare(intent, CONTEXT);
    assert.equal(res.result.status, 'simulation_failed');
    const m = observer.byRequest.get('req-live-timeout')!;
    assert.equal(m.closed, true);
    assert.equal(await waitForPidExit(m.forks[0]!.pid), true);
    assert.equal(container.sessionStatus().activeSessions, 0);
  });

  // Explicit cancellation via container.close() mid-run
  await withRealContainer({}, async (container) => {
    let openedPid: number | undefined;
    let capturedSession: SimulationSessionPort | undefined;
    const cancellingPort: SessionSimulatorPort = {
      async openSession(intent) {
        const inner = await container.sessions.openSession(intent);
        openedPid = inner.fork?.pid;
        capturedSession = inner;
        return {
          get stepCount() { return inner.stepCount; },
          get sessionId() { return inner.sessionId; },
          get fork() { return inner.fork; },
          async runStep(stepIndex, rollbackFailure, retain) {
            const report = await inner.runStep(stepIndex, rollbackFailure, retain);
            if (stepIndex === 1) {
              // Cancel/shut down the simulator while step 2 is about to run.
              await container.close();
            }
            return report;
          },
          ...(inner.rewindTo ? { rewindTo: (p, next) => inner.rewindTo!(p, next) } : {}),
          close: () => inner.close(),
        };
      },
    };
    const intent = ExecutionIntentSchema.parse({
      version: '1',
      requestId: 'req-live-cancel',
      chainId: 31337,
      account: { type: 'eoa', address: ACCOUNT },
      steps: [
        { kind: 'native_transfer', to: '0x2000000000000000000000000000000000000002', value: '1000', data: '0x' },
        { kind: 'native_transfer', to: '0x3000000000000000000000000000000000000003', value: '2000', data: '0x' },
      ],
    });
    const h = new Harness();
    h.resolve = () => intent;
    const deps = h.dependencies();
    const res = await createOrchestrator({ ...deps, simulator: cancellingPort }).prepare(intent, CONTEXT);
    assert.equal(res.result.status, 'simulation_failed');
    assert.equal((res.result as { errorCode: string | null }).errorCode, 'SIMULATION_ABORTED');
    assert.equal('ticketId' in res.result, false);
    assert.equal(res.hostOnly.handoff, undefined);
    assert.ok(openedPid !== undefined);
    assert.equal(await waitForPidExit(openedPid), true);
    assert.equal(container.sessionStatus().activeSessions, 0);
    assert.equal(container.sessionStatus().waiting, 0);
    // Outstanding checkpoints/session are invalidated and cannot be rewound after cancellation.
    await assert.rejects(() => capturedSession!.rewindTo!(0, intent), { code: 'SIMULATION_ABORTED' });
  });
});
