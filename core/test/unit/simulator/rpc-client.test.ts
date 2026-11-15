import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  SimulatorError,
  createSimulatorRpcClient,
  validateRpcChain,
} from '../../../src/simulator/index.js';

test('creates an HTTP RPC client without making a network request', () => {
  assert.doesNotThrow(() => createSimulatorRpcClient({
    rpcUrl: 'http://127.0.0.1:8545',
    timeoutMs: 1_000,
    retryCount: 0,
  }));
});

test('rejects invalid RPC configuration without exposing the URL', () => {
  for (const options of [
    { rpcUrl: 'file:///tmp/anvil.ipc' },
    { rpcUrl: 'not a URL' },
    { rpcUrl: 'http://127.0.0.1:8545', timeoutMs: 0 },
    { rpcUrl: 'http://127.0.0.1:8545', retryCount: -1 },
  ]) {
    assert.throws(
      () => createSimulatorRpcClient(options),
      (error: unknown) => error instanceof SimulatorError
        && error.code === 'RPC_CONFIGURATION_INVALID'
        && !error.toPayload().message.includes('/tmp/anvil.ipc'),
    );
  }
});

test('validates the RPC chain ID', async () => {
  const chainId = await validateRpcChain({
    async getChainId() {
      return 11155111;
    },
  }, 11155111);

  assert.equal(chainId, 11155111);
});

test('reports a stable chain mismatch', async () => {
  await assert.rejects(
    validateRpcChain({
      async getChainId() {
        return 1;
      },
    }, 11155111),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'CHAIN_MISMATCH'
      && error.stage === 'rpc'
      && error.retryable === false,
  );
});

test('sanitizes RPC failures and marks them retryable', async () => {
  const rawFailure = new Error('secret endpoint returned private response');
  await assert.rejects(
    validateRpcChain({
      async getChainId() {
        throw rawFailure;
      },
    }, 1),
    (error: unknown) => {
      if (!(error instanceof SimulatorError)) return false;
      assert.equal(error.code, 'RPC_UNAVAILABLE');
      assert.equal(error.retryable, true);
      assert.equal(error.cause, rawFailure);
      assert.doesNotMatch(JSON.stringify(error.toPayload()), /secret|private response/i);
      return true;
    },
  );
});

test('rejects an invalid expected chain ID before calling RPC', async () => {
  let called = false;
  await assert.rejects(
    validateRpcChain({
      async getChainId() {
        called = true;
        return 1;
      },
    }, 0),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'INVALID_INTENT'
      && error.stage === 'validation',
  );
  assert.equal(called, false);
});
