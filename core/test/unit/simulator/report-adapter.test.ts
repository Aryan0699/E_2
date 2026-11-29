import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ExecutionIntentSchema,
  SimulatorError,
  buildEoaSimulationReport,
  hashExecutionIntent,
  type EoaExecutionResult,
  type ObservedAccountState,
} from '../../../src/simulator/index.js';

const sender = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const recipient = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const token = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const tokenRecipient = '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC';
const transferData =
  '0xa9059cbb' +
  '0000000000000000000000003C44CdDdB6a900fa2b585dd299e03d12FA4293BC' +
  '0000000000000000000000000000000000000000000000000000000000000064';

const intent = ExecutionIntentSchema.parse({
  version: '1',
  requestId: 'report-1',
  chainId: 31337,
  account: { type: 'eoa', address: sender },
  steps: [
    { kind: 'native_transfer', to: recipient, value: '1000', data: '0x' },
    { kind: 'erc20_transfer', to: token, value: '0', data: transferData },
  ],
});

const successfulExecution: EoaExecutionResult = {
  steps: [
    {
      index: 1,
      kind: 'native_transfer',
      status: 'success',
      reasonCode: null,
      gasUsed: 21_000n,
      effectiveGasPrice: 2n,
      gasLimit: 25_000n,
      maxFeePerGas: 3n,
      maxPriorityFeePerGas: 1n,
      durationMs: 1,
    },
    {
      index: 2,
      kind: 'erc20_transfer',
      status: 'success',
      reasonCode: null,
      gasUsed: 50_000n,
      effectiveGasPrice: 2n,
      gasLimit: 60_000n,
      maxFeePerGas: 3n,
      maxPriorityFeePerGas: 1n,
      transfers: [{
        token: token.toLowerCase() as `0x${string}`,
        from: sender.toLowerCase() as `0x${string}`,
        to: tokenRecipient.toLowerCase() as `0x${string}`,
        value: 100n,
      }],
      durationMs: 1,
    },
  ],
};

function observed(
  nativeBalance: bigint,
  tokenBalance: bigint | null,
  blockNumber: bigint,
  metadata: { symbol: string | null; decimals: number | null } = {
    symbol: 'TEST',
    decimals: 18,
  },
): ObservedAccountState {
  return {
    blockNumber,
    account: sender.toLowerCase() as `0x${string}`,
    nativeBalance,
    nonce: blockNumber === 100n ? 7 : 9,
    tokens: [{
      token: token.toLowerCase() as `0x${string}`,
      balance: tokenBalance,
      symbolHidden: false,
      ...metadata,
    }],
    code: [],
  };
}

test('reports payable contract calls without ERC-20 decoding or claiming complete effect coverage', () => {
  const callIntent = ExecutionIntentSchema.parse({ ...intent, steps: [
    { kind: 'contract_call', to: token, value: '1000', data: '0xd0e30db0' },
  ] });
  const report = buildEoaSimulationReport({
    simulationId: 'sim-call', intent: callIntent, baseFeePerGas: 1n,
    before: { ...observed(1_000_000n, 0n, 100n), tokens: [] },
    after: { ...observed(957_000n, 0n, 101n), tokens: [] },
    execution: { steps: [{ ...successfulExecution.steps[0]!, kind: 'contract_call' }] },
    stateRestored: true, durationMs: 10,
  });
  assert.equal(report.outcome.allSucceeded, true);
  assert.equal(report.steps[0]?.kind, 'contract_call');
  assert.equal(report.checks.balanceChangesExplained, false);
  assert.ok(report.notices.includes('contract_effects_not_fully_checked'));
  assert.ok(!report.notices.includes('eth_change_unexplained'));
});

test('builds a valid factual report with gas and explained balance changes', () => {
  const report = buildEoaSimulationReport({
    simulationId: 'sim-1',
    intent,
    baseFeePerGas: 1n,
    before: observed(1_000_000n, 500n, 100n),
    after: observed(857_000n, 400n, 102n),
    execution: successfulExecution,
    stateRestored: true,
    durationMs: 10,
  });

  assert.deepEqual(report.outcome, { allSucceeded: true, failedStep: null });
  assert.equal(report.steps[0]?.transfers, undefined);
  assert.deepEqual(report.steps[1]?.transfers, [{
    token: token.toLowerCase(), from: sender.toLowerCase(), to: tokenRecipient.toLowerCase(), value: '100',
  }]);
  assert.equal(report.intentHash, hashExecutionIntent(intent));
  assert.deepEqual(report.gas, { estimated: '142000', maximum: '255000' });
  assert.deepEqual(report.accountState.native, {
    before: '1000000',
    after: '857000',
    change: '-143000',
  });
  assert.deepEqual(report.accountState.tokens[0], {
    token: token.toLowerCase(),
    symbol: 'TEST',
    decimals: 18,
    before: '500',
    after: '400',
    change: '-100',
  });
  assert.deepEqual(report.checks, {
    stateRestored: true,
    balanceChangesExplained: true,
  });
  assert.deepEqual(report.notices, []);
});

test('reports a mined revert, its gas cost, and later not-run steps', () => {
  const execution: EoaExecutionResult = {
    steps: [
      {
        ...successfulExecution.steps[0]!,
        status: 'reverted',
        reasonCode: 'token_refused',
      },
      {
        index: 2,
        kind: 'erc20_transfer',
        status: 'not_run',
        reasonCode: null,
        durationMs: 0,
      },
    ],
  };

  const report = buildEoaSimulationReport({
    simulationId: 'sim-revert',
    intent,
    baseFeePerGas: 1n,
    before: observed(1_000_000n, 500n, 100n),
    after: observed(958_000n, 500n, 101n),
    execution,
    stateRestored: true,
    durationMs: 8,
  });

  assert.deepEqual(report.outcome, { allSucceeded: false, failedStep: 1 });
  assert.equal(report.steps[0]?.estimatedGasCost, '42000');
  assert.equal(report.steps[1]?.estimatedGasCost, '0');
  assert.ok(report.steps.every((step) => step.transfers === undefined));
  assert.equal(report.checks.balanceChangesExplained, true);
});

test('reports protocol ETH evidence without requiring a token balance', () => {
  const execution: EoaExecutionResult = {
    steps: [{
      ...successfulExecution.steps[0]!,
      transfers: [{ kind: 'native', from: sender, to: recipient, value: 1000n }],
    }],
  };
  const state = (nativeBalance: bigint, block: bigint) => ({
    ...observed(nativeBalance, null, block), tokens: [],
  });
  const report = buildEoaSimulationReport({
    simulationId: 'sim-native-log',
    intent: { ...intent, steps: intent.steps.slice(0, 1) },
    baseFeePerGas: 1n,
    before: state(1_000_000n, 100n),
    after: state(957_000n, 101n),
    execution,
    stateRestored: true,
    durationMs: 10,
  });
  assert.deepEqual(report.steps[0]?.transfers, [{ kind: 'native', from: sender, to: recipient, value: '1000' }]);
  assert.deepEqual(report.notices, []);
  assert.equal(report.checks.balanceChangesExplained, true);
});

test('omits events from a successful step rolled back before the reported state', () => {
  const report = buildEoaSimulationReport({
    simulationId: 'sim-rolled-back',
    intent,
    baseFeePerGas: 1n,
    before: observed(1_000_000n, 500n, 100n),
    after: observed(957_000n, 500n, 101n),
    execution: successfulExecution,
    rolledBackSteps: new Set([2]),
    stateRestored: true,
    durationMs: 10,
  });

  assert.equal(report.steps[1]?.status, 'success');
  assert.equal(report.steps[1]?.transfers, undefined);
  assert.equal(report.accountState.tokens[0]?.change, '0');
});

test('marks unreadable token balances as incomplete without inventing values', () => {
  const report = buildEoaSimulationReport({
    simulationId: 'sim-unreadable-token',
    intent,
    baseFeePerGas: 1n,
    before: observed(1_000_000n, null, 100n),
    after: observed(857_000n, null, 102n),
    execution: successfulExecution,
    stateRestored: true,
    durationMs: 10,
  });

  assert.deepEqual(report.accountState.tokens, []);
  assert.equal(report.checks.balanceChangesExplained, false);
  assert.deepEqual(report.notices, [
    'token_balance_unavailable',
    'balance_changes_unexplained',
  ]);
});

test('flags unexpected balance changes for post-simulation policy', () => {
  const report = buildEoaSimulationReport({
    simulationId: 'sim-unexplained',
    intent,
    baseFeePerGas: 1n,
    before: observed(1_000_000n, 500n, 100n),
    after: observed(856_999n, 399n, 102n),
    execution: successfulExecution,
    stateRestored: true,
    durationMs: 10,
  });

  assert.equal(report.checks.balanceChangesExplained, false);
  assert.deepEqual(report.notices, [
    'balance_changes_unexplained',
    'eth_change_unexplained',
    'unexpected_token_change',
    'events_disagree_with_balance',
  ]);
});

test('drops token metadata that changes during simulation', () => {
  const report = buildEoaSimulationReport({
    simulationId: 'sim-metadata-change',
    intent,
    baseFeePerGas: 1n,
    before: observed(1_000_000n, 500n, 100n, { symbol: 'OLD', decimals: 18 }),
    after: observed(857_000n, 400n, 102n, { symbol: 'NEW', decimals: 6 }),
    execution: successfulExecution,
    stateRestored: true,
    durationMs: 10,
  });

  assert.equal(report.accountState.tokens[0]?.symbol, null);
  assert.equal(report.accountState.tokens[0]?.decimals, null);
});

test('reports failed restoration as a factual check and notice', () => {
  const report = buildEoaSimulationReport({
    simulationId: 'sim-not-restored',
    intent,
    baseFeePerGas: 1n,
    before: observed(1_000_000n, 500n, 100n),
    after: observed(857_000n, 400n, 102n),
    execution: successfulExecution,
    stateRestored: false,
    durationMs: 10,
  });

  assert.equal(report.checks.stateRestored, false);
  assert.deepEqual(report.notices, ['state_not_restored']);
});

test('rejects mismatched execution structure and incomplete mined gas facts', () => {
  const common = {
    simulationId: 'sim-invalid',
    intent,
    baseFeePerGas: 1n,
    before: observed(1_000_000n, 500n, 100n),
    after: observed(857_000n, 400n, 102n),
    stateRestored: true,
    durationMs: 10,
  };

  assert.throws(
    () => buildEoaSimulationReport({
      ...common,
      execution: { steps: successfulExecution.steps.slice(0, 1) },
    }),
    isReportError,
  );
  assert.throws(
    () => buildEoaSimulationReport({
      ...common,
      execution: {
        steps: [
          { ...successfulExecution.steps[0]!, gasUsed: undefined } as never,
          successfulExecution.steps[1]!,
        ],
      },
    }),
    isReportError,
  );
});

function isReportError(error: unknown): boolean {
  return error instanceof SimulatorError
    && error.code === 'REPORT_INVALID'
    && error.stage === 'report';
}
