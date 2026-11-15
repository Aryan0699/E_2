import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';
import {
  createPublicClient,
  createTestClient,
  http,
  type Address,
} from 'viem';

import { ExecutionIntentSchema } from '../../../src/domain/execution-intent.js';
import { createSimulatorContainer } from '../../../src/simulator/simulator.service.js';
import { testConfig, testLogger } from '../../helpers.js';

const RUN_E2E = process.env['RUN_SIMULATOR_E2E'] === '1';

test('simulates and restores a real transaction on a managed Anvil fork', {
  skip: !RUN_E2E,
  timeout: 30_000,
}, async () => {
  const sourcePort = await freePort();
  const forkPort = await freePort();
  const anvilBin = process.env['SIMULATOR_ANVIL_BIN'] ?? 'anvil';
  const source = spawn(anvilBin, [
    '--host', '127.0.0.1',
    '--port', String(sourcePort),
    '--chain-id', '31337',
    '--silent',
  ], { stdio: 'ignore' });

  let container: Awaited<ReturnType<typeof createSimulatorContainer>> | undefined;
  try {
    const sourceRpcUrl = `http://127.0.0.1:${sourcePort}`;
    await waitForRpc(sourceRpcUrl);
    const config = testConfig({
      SIMULATOR_ENABLED: 'true',
      SIMULATOR_ANVIL_BIN: anvilBin,
      SIMULATOR_FORK_URL: sourceRpcUrl,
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
    source.kill('SIGTERM');
    if (source.exitCode === null && source.signalCode === null) {
      await Promise.race([
        once(source, 'exit'),
        new Promise((resolve) => setTimeout(resolve, 2_000)),
      ]);
    }
    if (source.exitCode === null && source.signalCode === null) source.kill('SIGKILL');
  }
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not allocate a test port.');
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

async function waitForRpc(rpcUrl: string): Promise<void> {
  const client = createPublicClient({ transport: http(rpcUrl, { retryCount: 0, timeout: 250 }) });
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      if (await client.getChainId() === 31337) return;
    } catch {
      // Anvil is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Source Anvil did not become ready.');
}
