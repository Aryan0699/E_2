import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  SimulatorError,
  hashExecutionIntent,
  toSimulatorError,
  type ExecutionIntent,
  type SimulationReport,
  type Simulator,
} from '../../../src/simulator/index.js';

test('Simulator interface accepts an ExecutionIntent and returns a SimulationReport', async () => {
  const intent = {
    version: '1',
    requestId: 'req-1',
    chainId: 31337,
    account: {
      type: 'eoa',
      address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
    },
    steps: [{
      kind: 'native_transfer',
      to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
      value: '1',
      data: '0x',
    }],
  } satisfies ExecutionIntent;

  const expected = {
    version: '1',
    simulationId: 'sim-1',
    requestId: 'req-1',
    intentHash: hashExecutionIntent(intent),
    chain: { chainId: 31337, blockNumber: '1', baseFeePerGas: '1' },
    account: intent.account,
    outcome: { allSucceeded: true, failedStep: null },
    steps: [{
      index: 1,
      kind: 'native_transfer',
      status: 'success',
      reasonCode: null,
      gasUsed: '21000',
      estimatedGasCost: '21000',
      maxGasCost: '21000',
    }],
    gas: { estimated: '21000', maximum: '21000' },
    accountState: {
      native: { before: '22000', after: '1000', change: '-21000' },
      tokens: [],
    },
    notices: [],
    checks: { stateRestored: true, balanceChangesExplained: true },
    durationMs: 1,
  } satisfies SimulationReport;

  const simulator: Simulator = {
    async simulate(receivedIntent) {
      assert.equal(receivedIntent, intent);
      return expected;
    },
  };

  assert.equal(await simulator.simulate(intent), expected);
});

test('SimulatorError emits a stable safe payload without its cause', () => {
  const secretCause = new Error('RPC credential and raw node response');
  const error = new SimulatorError(
    'RPC_UNAVAILABLE',
    'rpc',
    'The configured chain RPC is unavailable.',
    { cause: secretCause },
  );

  assert.deepEqual(error.toPayload(), {
    code: 'RPC_UNAVAILABLE',
    stage: 'rpc',
    message: 'The configured chain RPC is unavailable.',
    retryable: true,
  });
  assert.equal(error.cause, secretCause);
  assert.doesNotMatch(JSON.stringify(error.toPayload()), /credential|raw node/i);
});

test('non-simulator failures become a non-retryable safe internal error', () => {
  const original = new Error('malicious raw revert text');
  const error = toSimulatorError(original, 'execution');

  assert.equal(error.code, 'INTERNAL_ERROR');
  assert.equal(error.stage, 'execution');
  assert.equal(error.retryable, false);
  assert.equal(error.cause, original);
  assert.doesNotMatch(JSON.stringify(error.toPayload()), /malicious|revert/i);
});

test('existing SimulatorError identity and retry override are preserved', () => {
  const original = new SimulatorError(
    'CHAIN_MISMATCH',
    'rpc',
    'The RPC chain does not match the intent.',
    { retryable: true },
  );

  assert.equal(toSimulatorError(original, 'execution'), original);
  assert.equal(original.retryable, true);
});
