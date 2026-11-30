import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Hash } from 'viem';

import {
  EoaExecutor,
  ExecutionIntentSchema,
  buildEoaSimulationReport,
  hashExecutionIntent,
  type EoaExecutionClient,
  type EoaExecutionResult,
  type EoaReceipt,
  type EoaTransactionDetails,
  type EoaTransactionRequest,
  type ObservedAccountState,
} from '../../../src/simulator/index.js';

const sender = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const dexRouter = '0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D';
const stakingContract = '0x000000000000000000000000000000000000dEaD';
const rewardContract = '0x5FbDB2315678afecb367f032d93F642f64180aa3';
const rewardToken = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48';

// Sample calldata for contract calls
const swapCalldata = '0x38ed17390000000000000000000000000000000000000000000000000000000000000001';
const stakeCalldata = '0xa694fc3a0000000000000000000000000000000000000000000000000000000000000064';
const claimCalldata = '0x4e71d92d';

class FakeEoaClient implements EoaExecutionClient {
  pendingNonce = 10;
  automine = true;
  receipts: Map<number, EoaReceipt> = new Map();
  defaultReceipt: EoaReceipt = {
    status: 'success',
    blockNumber: 101n,
    gasUsed: 50_000n,
    effectiveGasPrice: 2n,
    logs: [],
  };
  transaction: EoaTransactionDetails = {
    gas: 60_000n,
    maxFeePerGas: 3n,
    maxPriorityFeePerGas: 1n,
    gasPrice: null,
  };
  sendError: unknown;
  replayError: unknown;
  nonceError: unknown;
  stopError: unknown;
  impersonated = false;
  stopped = false;
  mined = 0;
  dropped: Hash[] = [];
  readonly requests: EoaTransactionRequest[] = [];
  readonly replays: { request: EoaTransactionRequest; blockNumber: bigint }[] = [];

  async impersonateAccount(): Promise<void> {
    this.impersonated = true;
  }
  async stopImpersonatingAccount(): Promise<void> {
    if (this.stopError) throw this.stopError;
    this.stopped = true;
  }
  async getAutomine(): Promise<boolean> {
    return this.automine;
  }
  async getPendingNonce(): Promise<number> {
    if (this.nonceError) throw this.nonceError;
    return this.pendingNonce;
  }
  async sendTransaction(request: EoaTransactionRequest): Promise<Hash> {
    if (this.sendError) throw this.sendError;
    this.requests.push(request);
    this.pendingNonce += 1;
    return `0x${'a'.repeat(63)}${this.requests.length}` as Hash;
  }
  async mineBlock(): Promise<void> {
    this.mined += 1;
  }
  async getTransactionReceipt(hash: Hash): Promise<EoaReceipt | null> {
    const stepNumber = this.requests.findIndex(
      (_, i) => `0x${'a'.repeat(63)}${i + 1}` === hash,
    );
    return this.receipts.get(stepNumber + 1) ?? this.defaultReceipt;
  }
  async getTransaction(): Promise<EoaTransactionDetails> {
    return this.transaction;
  }
  async dropTransaction(hash: Hash): Promise<void> {
    this.dropped.push(hash);
  }
  async replayCall(request: EoaTransactionRequest, blockNumber: bigint): Promise<void> {
    this.replays.push({ request, blockNumber });
    if (this.replayError) throw this.replayError;
  }
}

function observed(
  nativeBalance: bigint,
  tokenBalance: bigint | null,
  blockNumber: bigint,
  codes: { address: string; kind: 'none' | 'contract' | 'delegated' }[] = [],
): ObservedAccountState {
  return {
    blockNumber,
    account: sender.toLowerCase() as `0x${string}`,
    nativeBalance,
    nonce: 10,
    tokens: [{
      token: rewardToken.toLowerCase() as `0x${string}`,
      balance: tokenBalance,
      symbolHidden: false,
      symbol: 'USDC',
      decimals: 6,
    }],
    code: codes.map((c) => ({
      address: c.address.toLowerCase() as `0x${string}`,
      kind: c.kind,
    })),
  };
}

test('multiple contract calls: validates execution intent with 3 distinct contract calls', () => {
  const intent = ExecutionIntentSchema.parse({
    version: '1',
    requestId: 'multi-call-1',
    chainId: 31337,
    account: { type: 'eoa', address: sender },
    steps: [
      {
        kind: 'contract_call',
        to: dexRouter,
        value: '100000000000000000', // 0.1 ETH sent with call
        data: swapCalldata,
      },
      {
        kind: 'contract_call',
        to: stakingContract,
        value: '0',
        data: stakeCalldata,
      },
      {
        kind: 'contract_call',
        to: rewardContract,
        value: '0',
        data: claimCalldata,
      },
    ],
  });

  assert.equal(intent.steps.length, 3);
  assert.equal(intent.steps[0]?.kind, 'contract_call');
  assert.equal(intent.steps[1]?.kind, 'contract_call');
  assert.equal(intent.steps[2]?.kind, 'contract_call');
  assert.equal(intent.steps[0]?.value, '100000000000000000');
  assert.equal(intent.steps[1]?.value, '0');
  assert.equal(intent.steps[2]?.value, '0');
});

test('multiple contract calls: EoaExecutor executes all contract call steps in sequential order with proper nonces', async () => {
  const intent = ExecutionIntentSchema.parse({
    version: '1',
    requestId: 'multi-call-exec-1',
    chainId: 31337,
    account: { type: 'eoa', address: sender },
    steps: [
      { kind: 'contract_call', to: dexRouter, value: '1000', data: swapCalldata },
      { kind: 'contract_call', to: stakingContract, value: '0', data: stakeCalldata },
      { kind: 'contract_call', to: rewardContract, value: '0', data: claimCalldata },
    ],
  });

  const client = new FakeEoaClient();
  const executor = new EoaExecutor(client);
  const result = await executor.execute(intent);

  assert.equal(result.steps.length, 3);
  assert.equal(client.requests.length, 3);

  // Check each request dispatched to the client (to addresses are normalized to lowercase)
  assert.equal(client.requests[0]?.to, dexRouter.toLowerCase());
  assert.equal(client.requests[0]?.data, swapCalldata);
  assert.equal(client.requests[0]?.value, 1000n);
  assert.equal(client.requests[0]?.nonce, 10);

  assert.equal(client.requests[1]?.to, stakingContract.toLowerCase());
  assert.equal(client.requests[1]?.data, stakeCalldata);
  assert.equal(client.requests[1]?.value, 0n);
  assert.equal(client.requests[1]?.nonce, 11);

  assert.equal(client.requests[2]?.to, rewardContract.toLowerCase());
  assert.equal(client.requests[2]?.data, claimCalldata);
  assert.equal(client.requests[2]?.value, 0n);
  assert.equal(client.requests[2]?.nonce, 12);

  // All 3 completed successfully
  for (let i = 0; i < 3; i++) {
    assert.equal(result.steps[i]?.index, i + 1);
    assert.equal(result.steps[i]?.kind, 'contract_call');
    assert.equal(result.steps[i]?.status, 'success');
  }
});

test('multiple contract calls: buildEoaSimulationReport aggregates gas, checks balances, and generates contract notices', () => {
  const intent = ExecutionIntentSchema.parse({
    version: '1',
    requestId: 'multi-call-report-1',
    chainId: 31337,
    account: { type: 'eoa', address: sender },
    steps: [
      { kind: 'contract_call', to: dexRouter, value: '0', data: swapCalldata },
      { kind: 'contract_call', to: stakingContract, value: '0', data: stakeCalldata },
      { kind: 'contract_call', to: rewardContract, value: '0', data: claimCalldata },
    ],
  });

  // Step 1: gasUsed 40k, Step 2: gasUsed 50k, Step 3: gasUsed 30k (total 120k at gasPrice 2 = 240,000 wei)
  // Step 3 emits an ERC20 Transfer event rewarding the user with 50 USDC tokens
  const execution: EoaExecutionResult = {
    steps: [
      {
        index: 1,
        kind: 'contract_call',
        status: 'success',
        reasonCode: null,
        gasUsed: 40_000n,
        effectiveGasPrice: 2n,
        gasLimit: 50_000n,
        maxFeePerGas: 3n,
        maxPriorityFeePerGas: 1n,
        durationMs: 2,
      },
      {
        index: 2,
        kind: 'contract_call',
        status: 'success',
        reasonCode: null,
        gasUsed: 50_000n,
        effectiveGasPrice: 2n,
        gasLimit: 60_000n,
        maxFeePerGas: 3n,
        maxPriorityFeePerGas: 1n,
        durationMs: 3,
      },
      {
        index: 3,
        kind: 'contract_call',
        status: 'success',
        reasonCode: null,
        gasUsed: 30_000n,
        effectiveGasPrice: 2n,
        gasLimit: 40_000n,
        maxFeePerGas: 3n,
        maxPriorityFeePerGas: 1n,
        transfers: [{
          token: rewardToken.toLowerCase() as `0x${string}`,
          from: rewardContract.toLowerCase() as `0x${string}`,
          to: sender.toLowerCase() as `0x${string}`,
          value: 50n,
        }],
        durationMs: 2,
      },
    ],
  };

  const initialNative = 1_000_000n;
  const gasPaid = (40_000n + 50_000n + 30_000n) * 2n; // 240,000n
  const finalNative = initialNative - gasPaid; // 760,000n

  const codes = [
    { address: dexRouter, kind: 'contract' as const },
    { address: stakingContract, kind: 'contract' as const },
    { address: rewardContract, kind: 'contract' as const },
  ];

  const report = buildEoaSimulationReport({
    simulationId: 'sim-multi-1',
    intent,
    baseFeePerGas: 1n,
    before: observed(initialNative, 100n, 100n, codes),
    after: observed(finalNative, 150n, 103n, codes),
    execution,
    stateRestored: true,
    durationMs: 15,
  });

  // Verify all 3 contract calls appear in report
  assert.equal(report.steps.length, 3);
  assert.equal(report.steps[0]?.kind, 'contract_call');
  assert.equal(report.steps[1]?.kind, 'contract_call');
  assert.equal(report.steps[2]?.kind, 'contract_call');

  // Verify gas sums
  assert.equal(report.gas.estimated, '240000'); // (40k + 50k + 30k) * 2
  assert.equal(report.gas.maximum, '450000'); // (50k + 60k + 40k) * 3

  // Outcome
  assert.equal(report.outcome.allSucceeded, true);
  assert.equal(report.outcome.failedStep, null);

  // Native ETH changes match exactly the gas paid across all 3 contract calls
  assert.equal(report.accountState.native.change, '-240000');

  // Because Step 3 received an unrequested token, simulator flags unexpected_token notice
  assert.ok(report.notices.includes('unexpected_token'));
  assert.ok(report.notices.includes('balance_changes_unexplained'));
  assert.equal(report.checks.balanceChangesExplained, false);

  // Recipient contract notice
  assert.ok(report.notices.includes('recipient_is_contract'));
});

test('multiple contract calls: intermediate step revert marks subsequent contract calls as not_run', async () => {
  const intent = ExecutionIntentSchema.parse({
    version: '1',
    requestId: 'multi-call-fail-1',
    chainId: 31337,
    account: { type: 'eoa', address: sender },
    steps: [
      { kind: 'contract_call', to: dexRouter, value: '0', data: swapCalldata },
      { kind: 'contract_call', to: stakingContract, value: '0', data: stakeCalldata },
      { kind: 'contract_call', to: rewardContract, value: '0', data: claimCalldata },
    ],
  });

  const client = new FakeEoaClient();
  // Step 2 reverts
  client.receipts.set(2, {
    status: 'reverted',
    blockNumber: 102n,
    gasUsed: 25_000n,
    effectiveGasPrice: 2n,
    logs: [],
  });
  client.replayError = new Error('execution reverted: InsufficientBalance');

  const executor = new EoaExecutor(client);
  const result = await executor.execute(intent);

  assert.equal(result.steps.length, 3);
  assert.equal(result.steps[0]?.status, 'success');
  assert.equal(result.steps[1]?.status, 'reverted');
  assert.equal(result.steps[1]?.reasonCode, 'contract_reverted');
  assert.equal(result.steps[2]?.status, 'not_run');

  // Only 2 transactions were sent on chain; 3rd was skipped
  assert.equal(client.requests.length, 2);

  const report = buildEoaSimulationReport({
    simulationId: 'sim-multi-fail-1',
    intent,
    baseFeePerGas: 1n,
    before: observed(1_000_000n, 100n, 100n),
    after: observed(850_000n, 100n, 102n),
    execution: result,
    stateRestored: true,
    durationMs: 10,
  });

  assert.equal(report.outcome.allSucceeded, false);
  assert.equal(report.outcome.failedStep, 2);
  assert.equal(report.steps[0]?.status, 'success');
  assert.equal(report.steps[1]?.status, 'reverted');
  assert.equal(report.steps[2]?.status, 'not_run');
  assert.equal(report.steps[2]?.gasUsed, '0');
  assert.equal(report.steps[2]?.estimatedGasCost, '0');
});

test('multiple contract calls: arbitrary contract calls disclose unverified effects despite balanced native totals', () => {
  const intent = ExecutionIntentSchema.parse({
    version: '1',
    requestId: 'multi-call-pure-1',
    chainId: 31337,
    account: { type: 'eoa', address: sender },
    steps: [
      { kind: 'contract_call', to: dexRouter, value: '5000', data: swapCalldata },
      { kind: 'contract_call', to: stakingContract, value: '0', data: stakeCalldata },
    ],
  });

  const execution: EoaExecutionResult = {
    steps: [
      {
        index: 1,
        kind: 'contract_call',
        status: 'success',
        reasonCode: null,
        gasUsed: 40_000n,
        effectiveGasPrice: 2n,
        gasLimit: 50_000n,
        maxFeePerGas: 3n,
        maxPriorityFeePerGas: 1n,
        durationMs: 2,
      },
      {
        index: 2,
        kind: 'contract_call',
        status: 'success',
        reasonCode: null,
        gasUsed: 30_000n,
        effectiveGasPrice: 2n,
        gasLimit: 40_000n,
        maxFeePerGas: 3n,
        maxPriorityFeePerGas: 1n,
        durationMs: 2,
      },
    ],
  };

  const initialNative = 1_000_000n;
  const gasPaid = (40_000n + 30_000n) * 2n; // 140_000n
  // Step 1 sends 0 ETH value in gas calculation check for contract_call
  const finalNative = initialNative - gasPaid;

  const codes = [
    { address: dexRouter, kind: 'contract' as const },
    { address: stakingContract, kind: 'contract' as const },
  ];

  const report = buildEoaSimulationReport({
    simulationId: 'sim-pure-1',
    intent,
    baseFeePerGas: 1n,
    before: {
      blockNumber: 100n,
      account: sender.toLowerCase() as `0x${string}`,
      nativeBalance: initialNative,
      nonce: 10,
      tokens: [],
      code: codes.map((c) => ({ address: c.address.toLowerCase() as `0x${string}`, kind: c.kind })),
    },
    after: {
      blockNumber: 102n,
      account: sender.toLowerCase() as `0x${string}`,
      nativeBalance: finalNative,
      nonce: 12,
      tokens: [],
      code: codes.map((c) => ({ address: c.address.toLowerCase() as `0x${string}`, kind: c.kind })),
    },
    execution,
    stateRestored: true,
    durationMs: 8,
  });

  assert.equal(report.steps.length, 2);
  assert.equal(report.checks.balanceChangesExplained, false);
  assert.ok(report.notices.includes('contract_effects_not_fully_checked'));
  assert.equal(report.accountState.native.change, '-140000');
  assert.equal(report.gas.estimated, '140000');
  assert.equal(report.gas.maximum, '270000'); // (50k + 40k) * 3
  assert.ok(report.notices.includes('recipient_is_contract'));
  assert.ok(!report.notices.includes('unexpected_token'));
});
