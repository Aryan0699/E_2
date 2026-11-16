import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ExecutionIntentSchema, type ExecutionIntent } from '../../../src/domain/execution-intent.js';
import type { SimulationReport } from '../../../src/domain/simulation-report.js';
import { cutIntent } from '../../../src/simulator/eoa/eoa-session.js';
import { createSimulatorContainer } from '../../../src/simulator/simulator.service.js';
import { testConfig, testLogger } from '../../helpers.js';
import { ANVIL_BIN, RUN_SIMULATOR_E2E, freePort, startSourceChain } from './anvil.helpers.js';

// Anvil's first default account: funded with 10000 ETH on the source chain, so every fresh fork sees it funded.
const ACCOUNT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';

function threeStepIntent(): ExecutionIntent {
  return ExecutionIntentSchema.parse({
    version: '1',
    requestId: 'session-e2e',
    chainId: 31337,
    account: { type: 'eoa', address: ACCOUNT },
    steps: [
      { kind: 'native_transfer', to: '0x2000000000000000000000000000000000000002', value: '1000', data: '0x' },
      { kind: 'native_transfer', to: '0x3000000000000000000000000000000000000003', value: '2000', data: '0x' },
      { kind: 'native_transfer', to: '0x4000000000000000000000000000000000000004', value: '3000', data: '0x' },
    ],
  });
}

/** Everything in a report except the per-run id and timing. */
function facts(report: SimulationReport) {
  const { simulationId: _id, durationMs: _duration, ...rest } = report;
  return rest;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function withContainer(run: (container: Awaited<ReturnType<typeof createSimulatorContainer>>) => Promise<void>) {
  const source = await startSourceChain();
  let container: Awaited<ReturnType<typeof createSimulatorContainer>> | undefined;
  try {
    const config = testConfig({
      SIMULATOR_ENABLED: 'true',
      SIMULATOR_ANVIL_BIN: ANVIL_BIN,
      SIMULATOR_FORK_URL: source.rpcUrl,
      SIMULATOR_CHAIN_ID: '31337',
      SIMULATOR_PORT: String(await freePort()),
      SIMULATOR_STARTUP_TIMEOUT_MS: '10000',
      SIMULATOR_RECEIPT_TIMEOUT_MS: '5000',
    });
    container = await createSimulatorContainer(config, testLogger(config));
    await run(container);
  } finally {
    await container?.close();
    await source.stop();
  }
}

test('a session step report equals simulate() on the intent cut to that step', {
  skip: !RUN_SIMULATOR_E2E,
  timeout: 60_000,
}, async () => {
  await withContainer(async (container) => {
    const intent = threeStepIntent();
    const session = await container.sessions.openSession(intent);
    try {
      for (const stepIndex of [1, 2, 3]) {
        const fromSession = await session.runStep(stepIndex);
        const fromSimulate = await container.simulator.simulate(cutIntent(intent, stepIndex));
        assert.deepEqual(facts(fromSession), facts(fromSimulate), `step ${stepIndex}`);
        assert.equal(fromSession.outcome.allSucceeded, true);
        assert.equal(fromSession.checks.balanceChangesExplained, true);
      }
    } finally {
      await session.close();
    }
  });
});

test('concurrent sessions run on separate forks that are killed on close', {
  skip: !RUN_SIMULATOR_E2E,
  timeout: 60_000,
}, async () => {
  await withContainer(async (container) => {
    const [first, second] = await Promise.all([
      container.sessions.openSession(threeStepIntent()),
      container.sessions.openSession(threeStepIntent()),
    ]);
    const pids = (container.sessions as unknown as { pids(): number[] }).pids();
    assert.equal(pids.length, 2);
    assert.notEqual(pids[0], pids[1]);

    // Step 1 on the first fork must not change what the second fork sees.
    const firstReport = await first.runStep(1);
    const secondReport = await second.runStep(1);
    assert.deepEqual(firstReport.accountState, secondReport.accountState);

    await Promise.all([first.close(), second.close()]);
    assert.equal(container.sessionStatus().activeSessions, 0);
    for (const pid of pids) assert.equal(isAlive(pid), false, `fork ${pid} still running`);
  });
});
