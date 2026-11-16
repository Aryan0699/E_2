import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ConfigError } from '../../../src/config/env.js';
import {
  SimulatorError,
  createSimulatorContainer,
  createSimulatorViemClients,
} from '../../../src/simulator/index.js';
import { testConfig, testLogger } from '../../helpers.js';

test('keeps the simulator disabled by default', async () => {
  const config = testConfig({});
  assert.equal(config.simulator.enabled, false);
  assert.equal(config.simulator.forkUrl, undefined);
  assert.equal(config.simulator.chainId, undefined);

  await assert.rejects(
    createSimulatorContainer(config, testLogger(config)),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'FORK_CONFIGURATION_INVALID',
  );
});

test('requires fork URL and chain ID when the simulator is enabled', () => {
  assert.throws(
    () => testConfig({ SIMULATOR_ENABLED: 'true' }),
    (error: unknown) => error instanceof ConfigError
      && error.issues.some((issue) => issue.startsWith('SIMULATOR_FORK_URL:'))
      && error.issues.some((issue) => issue.startsWith('SIMULATOR_CHAIN_ID:')),
  );
});

test('parses a pinned simulator configuration', () => {
  const config = testConfig({
    SIMULATOR_ENABLED: 'true',
    SIMULATOR_FORK_URL: 'https://rpc.example/private-key',
    SIMULATOR_CHAIN_ID: '11155111',
    SIMULATOR_FORK_BLOCK: '12101000',
    SIMULATOR_PORT: '18545',
    SIMULATOR_RPC_RETRY_COUNT: '2',
  });

  assert.deepEqual(config.simulator, {
    enabled: true,
    anvilBin: 'anvil',
    forkUrl: 'https://rpc.example/private-key',
    chainId: 11155111,
    forkBlockNumber: 12_101_000n,
    host: '127.0.0.1',
    port: 18_545,
    startupTimeoutMs: 30_000,
    shutdownTimeoutMs: 5_000,
    pollIntervalMs: 100,
    rpcTimeoutMs: 10_000,
    rpcRetryCount: 2,
    receiptTimeoutMs: 60_000,
    receiptPollIntervalMs: 50,
    timeoutMs: 30_000,
    maxRestarts: 3,
    restartWindowMs: 300_000,
    restartBackoffMs: 500,
    maxSessions: 4,
    sessionWaitMs: 10_000,
    sessionTimeoutMs: 120_000,
  });
});

test('rejects unsafe simulator URLs and ports', () => {
  assert.throws(() => testConfig({
    SIMULATOR_ENABLED: 'true',
    SIMULATOR_FORK_URL: 'file:///tmp/private-rpc',
    SIMULATOR_CHAIN_ID: '1',
  }), ConfigError);
  assert.throws(() => testConfig({
    SIMULATOR_ENABLED: 'true',
    SIMULATOR_FORK_URL: 'https://rpc.example',
    SIMULATOR_CHAIN_ID: '1',
    SIMULATOR_PORT: '65536',
  }), ConfigError);
});

test('constructs all Viem simulator clients without making a request', () => {
  assert.doesNotThrow(() => createSimulatorViemClients({
    rpcUrl: 'http://127.0.0.1:18545',
    timeoutMs: 1_000,
    retryCount: 0,
  }));
});
