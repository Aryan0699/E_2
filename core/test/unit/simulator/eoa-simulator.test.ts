import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Address } from 'viem';

import {
  AnvilSnapshotIsolation,
  EoaSimulator,
  ExecutionIntentSchema,
  SimulatorError,
  hashExecutionIntent,
  sameObservedState,
  type AnvilSnapshotClient,
  type EoaExecutionResult,
  type EoaSimulationChainClient,
  type EoaSimulationExecutor,
  type EoaSimulationStateReader,
  type ObservedAccountState,
  type StateReadOptions,
} from '../../../src/simulator/index.js';

const sender = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const recipient = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';
const intent = ExecutionIntentSchema.parse({
  version: '1',
  requestId: 'eoa-simulator-1',
  chainId: 31337,
  account: { type: 'eoa', address: sender },
  steps: [{
    kind: 'native_transfer',
    to: recipient,
    value: '1000',
    data: '0x',
  }],
});

function state(nativeBalance: bigint, nonce: number, blockNumber: bigint): ObservedAccountState {
  return {
    blockNumber,
    account: sender.toLowerCase() as Address,
    nativeBalance,
    nonce,
    tokens: [],
    code: [
      { address: sender.toLowerCase() as Address, kind: 'none' },
      { address: recipient.toLowerCase() as Address, kind: 'none' },
    ],
  };
}

const before = state(100_000n, 7, 100n);
const after = state(57_000n, 8, 101n);
const execution: EoaExecutionResult = {
  steps: [{
    index: 1,
    kind: 'native_transfer',
    status: 'success',
    reasonCode: null,
    gasUsed: 21_000n,
    effectiveGasPrice: 2n,
    gasLimit: 21_000n,
    maxFeePerGas: 3n,
    maxPriorityFeePerGas: 1n,
    durationMs: 2,
  }],
};

class FakeSnapshotClient implements AnvilSnapshotClient {
  blockNumber = 100n;
  reverted = false;

  async getBlockNumber(): Promise<bigint> {
    return this.blockNumber;
  }

  async snapshot(): Promise<unknown> {
    return '0x1';
  }

  async revert(): Promise<void> {
    this.reverted = true;
    this.blockNumber = 100n;
  }
}

class FakeStateReader implements EoaSimulationStateReader {
  reads = 0;
  restoredState = before;

  async read(_intent: typeof intent, options: StateReadOptions = {}): Promise<ObservedAccountState> {
    this.reads += 1;
    if (options.blockNumber !== undefined) return this.restoredState;
    return this.reads === 1 ? before : after;
  }
}

class FakeExecutor implements EoaSimulationExecutor {
  calls = 0;

  async execute(): Promise<EoaExecutionResult> {
    this.calls += 1;
    return execution;
  }
}

class FakeChainClient implements EoaSimulationChainClient {
  chainId = 31337;
  baseFeePerGas: bigint | null = 1n;
  blockError: unknown;
  chainCalls = 0;

  async getChainId(): Promise<number> {
    this.chainCalls += 1;
    return this.chainId;
  }

  async getBlock(): Promise<{ baseFeePerGas: bigint | null }> {
    if (this.blockError) throw this.blockError;
    return { baseFeePerGas: this.baseFeePerGas };
  }
}

function setup() {
  const snapshotClient = new FakeSnapshotClient();
  const stateReader = new FakeStateReader();
  const executor = new FakeExecutor();
  const chainClient = new FakeChainClient();
  const times = [10, 25];
  const simulator = new EoaSimulator(
    {
      isolation: new AnvilSnapshotIsolation(snapshotClient),
      stateReader,
      executor,
      chainClient,
    },
    {
      simulationIdFactory: () => 'sim-complete-eoa',
      now: () => times.shift() ?? 25,
    },
  );
  return { simulator, snapshotClient, stateReader, executor, chainClient };
}

test('runs the complete EOA pipeline and returns a restored factual report', async () => {
  const context = setup();
  const report = await context.simulator.simulate(intent);

  assert.equal(context.snapshotClient.reverted, true);
  assert.equal(context.stateReader.reads, 3);
  assert.equal(context.executor.calls, 1);
  assert.equal(report.intentHash, hashExecutionIntent(intent));
  assert.equal(report.simulationId, 'sim-complete-eoa');
  assert.equal(report.chain.blockNumber, '100');
  assert.equal(report.chain.baseFeePerGas, '1');
  assert.equal(report.durationMs, 15);
  assert.equal(report.checks.stateRestored, true);
  assert.equal(report.checks.balanceChangesExplained, true);
});

test('uses zero base fee for a legacy chain block', async () => {
  const context = setup();
  context.chainClient.baseFeePerGas = null;

  const report = await context.simulator.simulate(intent);
  assert.equal(report.chain.baseFeePerGas, '0');
});

test('fails closed when full state does not match after revert', async () => {
  const context = setup();
  context.stateReader.restoredState = state(99_999n, 7, 100n);

  await assert.rejects(
    context.simulator.simulate(intent),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'RESTORE_FAILED',
  );
  assert.equal(context.snapshotClient.reverted, true);
});

test('rejects a chain mismatch before snapshot or execution', async () => {
  const context = setup();
  context.chainClient.chainId = 1;

  await assert.rejects(
    context.simulator.simulate(intent),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'CHAIN_MISMATCH',
  );
  assert.equal(context.stateReader.reads, 0);
  assert.equal(context.executor.calls, 0);
  assert.equal(context.snapshotClient.reverted, false);
});

test('restores the snapshot when reading the simulation block fails', async () => {
  const context = setup();
  context.chainClient.blockError = new Error('private upstream response');

  await assert.rejects(
    context.simulator.simulate(intent),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'STATE_READ_FAILED'
      && error.stage === 'before_state'
      && !JSON.stringify(error.toPayload()).match(/private|upstream/i),
  );
  assert.equal(context.snapshotClient.reverted, true);
});

test('rejects malformed and non-EOA intents before chain work', async () => {
  const malformed = setup();
  await assert.rejects(
    malformed.simulator.simulate({ ...intent, steps: [] } as never),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'INVALID_INTENT',
  );
  assert.equal(malformed.chainClient.chainCalls, 0);

  const smartAccount = setup();
  await assert.rejects(
    smartAccount.simulator.simulate({
      ...intent,
      account: { ...intent.account, type: 'simple' },
    }),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'INVALID_INTENT',
  );
  assert.equal(smartAccount.chainClient.chainCalls, 0);
});

test('compares restored state independently of address and array ordering', () => {
  const reordered: ObservedAccountState = {
    ...before,
    account: sender.toUpperCase().replace('0X', '0x') as Address,
    code: [...before.code].reverse(),
  };
  assert.equal(sameObservedState(before, reordered), true);
  assert.equal(sameObservedState(before, { ...reordered, nonce: 8 }), false);
});

test('reads tokens found in Transfer events at the pinned block, after, and on restore', async () => {
  const gift = '0xcf7ed3acca5a467e9e704c703e8d87f634fb0fc9' as Address;
  const giftState = (balance: bigint) => ({
    token: gift, balance, symbol: 'GIFT', symbolHidden: false, decimals: 6,
  });
  const reads: StateReadOptions[] = [];
  const stateReader: EoaSimulationStateReader = {
    async read(_intent, options = {}) {
      reads.push(options);
      if (options.extraTokens === undefined) return before;
      if (options.stage === 'after_state' && options.blockNumber === undefined) {
        return { ...after, tokens: [giftState(1n)] };
      }
      return { ...before, tokens: [giftState(0n)] };
    },
  };
  const executor: EoaSimulationExecutor = {
    async execute() {
      return {
        steps: [{
          ...execution.steps[0]!,
          transfers: [{ token: gift, from: recipient.toLowerCase() as Address, to: sender.toLowerCase() as Address, value: 1n }],
        }],
      };
    },
  };
  const simulator = new EoaSimulator({
    isolation: new AnvilSnapshotIsolation(new FakeSnapshotClient()),
    stateReader,
    executor,
    chainClient: new FakeChainClient(),
  });

  const report = await simulator.simulate(intent);

  assert.deepEqual(reads.map((options) => [options.stage, options.blockNumber, options.extraTokens]), [
    ['before_state', undefined, undefined],
    ['before_state', 100n, [gift]],
    ['after_state', undefined, [gift]],
    ['after_state', 100n, [gift]],
  ]);
  assert.equal(report.accountState.tokens[0]?.change, '1');
  assert.ok(report.notices.includes('unexpected_token'));
  assert.equal(report.checks.stateRestored, true);
});
