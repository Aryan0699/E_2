import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  evaluatePostPolicy,
  type PolicyRequest,
  type SimulationReport,
  type UserConfigurables,
} from '../../../src/policy/index.js';

const account = '0x1111111111111111111111111111111111111111';
const recipient = '0x2222222222222222222222222222222222222222';

const config: UserConfigurables = {
  version: '1',
  supportedOperations: ['native_transfer', 'erc20_transfer'],
  allowedChains: [11155111],
  maximumTransactionAmounts: [],
  maximumGasCosts: [{ chainId: 11155111, amount: '100' }],
  dailySpendingLimits: [],
  autopay: { enabled: false, maximumTransactionAmount: '0' },
};

function request(amount = '10'): PolicyRequest {
  return {
    requestId: 'r1',
    userId: 'u1',
    walletAddress: account,
    tasks: [
      {
        taskId: 't1',
        kind: 'native_transfer',
        chainId: 11155111,
        account: { type: 'eoa', address: account },
        recipient,
        asset: { kind: 'native' },
        amount,
      },
    ],
  };
}

function report(): SimulationReport {
  return {
    version: '1',
    simulationId: 's1',
    requestId: 'r1',
    chain: { chainId: 11155111, blockNumber: '1', baseFeePerGas: '1' },
    account: { type: 'eoa', address: account },
    outcome: { allSucceeded: true, failedStep: null },
    steps: [
      {
        index: 1,
        kind: 'native_transfer',
        status: 'success',
        reasonCode: null,
        gasUsed: '10',
        estimatedGasCost: '20',
        maxGasCost: '30',
      },
    ],
    gas: { estimated: '20', maximum: '30' },
    accountState: { native: { before: '100', after: '90', change: '-10' }, tokens: [] },
    notices: [],
    checks: { stateRestored: true, balanceChangesExplained: true },
    durationMs: 1,
  };
}

test('returns true and success for a successful matching simulation', () => {
  const simulation = report();
  const result = evaluatePostPolicy(request(), simulation, config);
  assert.deepEqual(result, { success: true, reason: 'success', policyId: null });
});

test('does not revalidate simulation outcome or simulator checks', () => {
  const simulation = report();
  const failed: SimulationReport = {
    ...simulation,
    outcome: { allSucceeded: false, failedStep: 1 },
    steps: [{ ...simulation.steps[0]!, status: 'reverted' }],
    checks: { stateRestored: false, balanceChangesExplained: false },
  };
  const result = evaluatePostPolicy(request(), failed, config);
  assert.deepEqual(result, { success: true, reason: 'success', policyId: null });
});

test('returns false when maximum gas exceeds the user limit', () => {
  const simulation = report();
  const expensive = { ...simulation, gas: { ...simulation.gas, maximum: '101' } };
  const result = evaluatePostPolicy(request(), expensive, config);
  assert.equal(result.success, false);
  assert.match(result.reason, /GAS_LIMIT_EXCEEDED/);
  assert.equal(result.policyId, 14);
});

test('daily spending limits are disabled in the current version', () => {
  const limited = { ...config, dailySpendingLimits: [{ chainId: 11155111, asset: 'native', amount: '15' }] };
  const result = evaluatePostPolicy(request('100'), report(), limited);
  assert.deepEqual(result, { success: true, reason: 'success', policyId: null });
});

test('does not revalidate request, chain, account, step count, order, or operation', () => {
  const input = request();
  const simulation = report();
  const trustedReport: SimulationReport = {
    ...simulation,
    requestId: 'different-request',
    chain: { ...simulation.chain, chainId: 1 },
    account: { type: 'kernel', address: recipient },
    steps: [{ ...simulation.steps[0]!, index: 7, kind: 'erc20_transfer' }],
  };
  const noGasLimitOnChainOne = { ...config, maximumGasCosts: [] };
  const result = evaluatePostPolicy(input, trustedReport, noGasLimitOnChainOne);
  assert.deepEqual(result, { success: true, reason: 'success', policyId: null });
});

test('an unset gas cap skips gas policy evaluation', () => {
  const simulation = report();
  const unchecked = { ...simulation, gas: { ...simulation.gas, maximum: 'unavailable' } };
  const noGasCap = { ...config, maximumGasCosts: [] };
  assert.deepEqual(evaluatePostPolicy(request(), unchecked, noGasCap), { success: true, reason: 'success', policyId: null });
});
