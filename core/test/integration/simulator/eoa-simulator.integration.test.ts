import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createTestClient,
  http,
  type Address,
} from 'viem';

import { ExecutionIntentSchema } from '../../../src/domain/execution-intent.js';
import { createSimulatorContainer } from '../../../src/simulator/simulator.service.js';
import { testConfig, testLogger } from '../../helpers.js';
import { ANVIL_BIN, RUN_SIMULATOR_E2E, freePort, startSourceChain } from './anvil.helpers.js';

test('simulates and restores a real transaction on a managed Anvil fork', {
  skip: !RUN_SIMULATOR_E2E,
  timeout: 30_000,
}, async () => {
  const source = await startSourceChain();
  const forkPort = await freePort();

  let container: Awaited<ReturnType<typeof createSimulatorContainer>> | undefined;
  try {
    const config = testConfig({
      SIMULATOR_ENABLED: 'true',
      SIMULATOR_ANVIL_BIN: ANVIL_BIN,
      SIMULATOR_FORK_URL: source.rpcUrl,
      SIMULATOR_CHAIN_ID: '31337',
      SIMULATOR_PORT: String(forkPort),
      SIMULATOR_STARTUP_TIMEOUT_MS: '10000',
      SIMULATOR_RECEIPT_TIMEOUT_MS: '5000',
    });
    container = await createSimulatorContainer(config, testLogger(config));

    const account = '0x1000000000000000000000000000000000000001' as Address;
    const recipient = '0x2000000000000000000000000000000000000002' as Address;
    const testClient = createTestClient({
      mode: 'anvil',
      transport: http(container.rpcUrl),
    });
    await testClient.setBalance({ address: account, value: 10n ** 18n });
    const intent = ExecutionIntentSchema.parse({
      version: '1',
      requestId: 'real-anvil-e2e',
      chainId: 31337,
      account: { type: 'eoa', address: account },
      steps: [{
        kind: 'native_transfer',
        to: recipient,
        value: '1',
        data: '0x',
      }],
    });

    const report = await container.simulator.simulate(intent);

    assert.equal(report.outcome.allSucceeded, true);
    assert.equal(report.steps[0]?.status, 'success');
    assert.equal(report.checks.stateRestored, true);
    assert.equal(report.checks.balanceChangesExplained, true);
    assert.equal(report.accountState.native.before, (10n ** 18n).toString());
  } finally {
    await container?.close();
    await source.stop();
  }
});

test('recovers when the managed Anvil fork is killed', {
  skip: !RUN_SIMULATOR_E2E,
  timeout: 30_000,
}, async () => {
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
      SIMULATOR_RESTART_BACKOFF_MS: '0',
    });
    container = await createSimulatorContainer(config, testLogger(config));
    const intent = ExecutionIntentSchema.parse({
      version: '1',
      requestId: 'fork-recovery',
      chainId: 31337,
      // Anvil account 0 is funded on the source chain, so no setup is needed after a restart.
      account: { type: 'eoa', address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' },
      steps: [{ kind: 'native_transfer', to: '0x2000000000000000000000000000000000000002', value: '1', data: '0x' }],
    });

    const first = await container.simulator.simulate(intent);
    const firstPid = container.status().pid;
    assert.ok(firstPid);
    process.kill(firstPid, 'SIGKILL');
    const deadline = Date.now() + 5_000;
    while (container.status().state === 'ready' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    const second = await container.simulator.simulate(intent);
    assert.notEqual(container.status().pid, firstPid);
    assert.equal(container.status().recentRestarts, 1);
    assert.equal(second.outcome.allSucceeded, true);
    assert.equal(second.accountState.native.before, first.accountState.native.before);
    assert.equal(second.intentHash, first.intentHash);
  } finally {
    await container?.close();
    await source.stop();
  }
});
