import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Address } from 'viem';

import {
  EoaSimulationSession,
  ExecutionIntentSchema,
  SimulationReportSchema,
  SimulatorError,
  cutIntent,
  hashExecutionIntent,
  type EoaSessionStepExecutor,
  type EoaSimulationChainClient,
  type EoaSimulationStateReader,
  type EoaStepExecution,
  type ExecutionIntent,
  type ObservedAccountState,
  type StateReadOptions,
} from '../../../src/simulator/index.js';

const sender = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const recipients = [
  '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
  '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC',
  '0x90F79bf6EB2c4f870365E785982E1f101E93b906',
];
const START_BLOCK = 100n;
const START_BALANCE = 1_000_000n;
const VALUE = 1_000n;
const GAS_COST = 21_000n * 2n;

function intent(accountType: 'eoa' | 'simple' = 'eoa'): ExecutionIntent {
  return ExecutionIntentSchema.parse({
    version: '1',
    requestId: 'session-1',
    chainId: 31337,
    account: { type: accountType, address: sender },
    steps: recipients.map((to) => ({ kind: 'native_transfer', to, value: VALUE.toString(), data: '0x' })),
  });
}

/** The fork: each executed step moves the head one block and spends value + gas. */
class FakeFork implements EoaSimulationStateReader, EoaSessionStepExecutor, EoaSimulationChainClient {
  executed = 0;
  chainId = 31337;
  failAtStep: number | undefined;
  throwAtStep: number | undefined;
  hangAtStep: number | undefined;
  readonly executeCalls: number[] = [];
  readonly reads: { steps: number; options: StateReadOptions }[] = [];

  async getChainId(): Promise<number> {
    return this.chainId;
  }

  async getBlock(): Promise<{ baseFeePerGas: bigint | null }> {
    return { baseFeePerGas: 1n };
  }

  async read(value: ExecutionIntent, options: StateReadOptions = {}): Promise<ObservedAccountState> {
    this.reads.push({ steps: value.steps.length, options });
    const spentSteps = options.blockNumber === START_BLOCK ? 0 : this.executed;
    return {
      blockNumber: options.blockNumber ?? START_BLOCK + BigInt(this.executed),
      account: sender.toLowerCase() as Address,
      nativeBalance: START_BALANCE - BigInt(spentSteps) * (VALUE + GAS_COST),
      nonce: 7 + spentSteps,
      tokens: [],
      code: [],
    };
  }

  async executeStep(value: ExecutionIntent, stepIndex: number): Promise<EoaStepExecution> {
    this.executeCalls.push(stepIndex);
    if (this.hangAtStep === stepIndex) return new Promise<EoaStepExecution>(() => undefined);
    if (this.throwAtStep === stepIndex) throw new SimulatorError('EXECUTION_FAILED', 'execution', 'boom');
    if (this.failAtStep === stepIndex) {
      return { index: stepIndex, kind: 'native_transfer', status: 'rejected', reasonCode: 'not_enough_eth', durationMs: 1 };
    }
    assert.equal(value.steps.length, 3, 'the executor always sees the full intent');
    this.executed += 1;
    return {
      index: stepIndex,
      kind: 'native_transfer',
      status: 'success',
      reasonCode: null,
      gasUsed: 21_000n,
      effectiveGasPrice: 2n,
      gasLimit: 21_000n,
      maxFeePerGas: 3n,
      maxPriorityFeePerGas: 1n,
      transfers: [],
      durationMs: 1,
    };
  }
}

async function open(fork = new FakeFork()) {
  const session = await EoaSimulationSession.open(
    intent(),
    { stateReader: fork, executor: fork, chainClient: fork },
    { simulationIdFactory: () => 'sim-session' },
  );
  return { session, fork };
}

function isCode(code: string) {
  return (error: unknown) => error instanceof SimulatorError && error.code === code;
}

test('opening a session pins the start block and runs no transaction', async () => {
  const { session, fork } = await open();
  assert.equal(session.stepCount, 3);
  assert.deepEqual(fork.executeCalls, []);
  assert.equal(fork.reads.length, 1);
});

test('each step runs once on top of the previous ones and reports the cut intent', async () => {
  const { session, fork } = await open();

  for (const stepIndex of [1, 2, 3]) {
    const report = await session.runStep(stepIndex);

    assert.doesNotThrow(() => SimulationReportSchema.parse(report));
    assert.equal(report.intentHash, hashExecutionIntent(intent()));
    assert.equal(report.sessionId, session.sessionId);
    assert.equal(report.steps.length, stepIndex);
    assert.equal(report.outcome.allSucceeded, true);
    assert.equal(report.chain.blockNumber, START_BLOCK.toString());
    assert.equal(report.accountState.native.before, START_BALANCE.toString());
    assert.equal(
      report.accountState.native.after,
      (START_BALANCE - BigInt(stepIndex) * (VALUE + GAS_COST)).toString(),
    );
    assert.equal(report.checks.balanceChangesExplained, true);
    assert.equal(report.checks.stateRestored, true);
  }

  assert.deepEqual(fork.executeCalls, [1, 2, 3], 'no step is replayed');
  const beforeReads = fork.reads.filter((read) => read.options.blockNumber === START_BLOCK);
  assert.deepEqual(beforeReads.map((read) => read.steps), [1, 2, 3], 'before-state is read at the start block');
});

test('the last step report has the hash of the full intent', async () => {
  const { session } = await open();
  await session.runStep(1);
  await session.runStep(2);
  const last = await session.runStep(3);
  assert.equal(last.intentHash, hashExecutionIntent(intent()));
});

test('steps must run once each, in order', async () => {
  const { session, fork } = await open();
  await assert.rejects(session.runStep(2), isCode('SESSION_INVALID'));
  await assert.rejects(session.runStep(0), isCode('SESSION_INVALID'));
  await session.runStep(1);
  await assert.rejects(session.runStep(1), isCode('SESSION_INVALID'));
  await session.runStep(2);
  await session.runStep(3);
  await assert.rejects(session.runStep(4), isCode('SESSION_INVALID'));
  assert.deepEqual(fork.executeCalls, [1, 2, 3]);
});

test('a failed step is reported and later steps cannot run', async () => {
  const fork = new FakeFork();
  fork.failAtStep = 2;
  const { session } = await open(fork);
  await session.runStep(1);

  const report = await session.runStep(2);
  assert.equal(report.outcome.allSucceeded, false);
  assert.equal(report.outcome.failedStep, 2);
  assert.equal(report.steps[1]?.status, 'rejected');

  await assert.rejects(session.runStep(3), isCode('SESSION_INVALID'));
  assert.deepEqual(fork.executeCalls, [1, 2]);
});

test('an execution error breaks the session', async () => {
  const fork = new FakeFork();
  fork.throwAtStep = 1;
  const { session } = await open(fork);
  await assert.rejects(session.runStep(1), isCode('EXECUTION_FAILED'));
  await assert.rejects(session.runStep(1), isCode('SESSION_INVALID'));
  await assert.rejects(session.runStep(2), isCode('SESSION_INVALID'));
});

test('a second step cannot start while one is running', async () => {
  const fork = new FakeFork();
  fork.hangAtStep = 1;
  const { session } = await open(fork);
  void session.runStep(1);
  await assert.rejects(session.runStep(2), isCode('SESSION_INVALID'));
});

test('a closed session refuses to run', async () => {
  const { session } = await open();
  session.markClosed();
  await assert.rejects(session.runStep(1), isCode('SESSION_INVALID'));
});

test('open rejects a non-EOA account and a fork on the wrong chain', async () => {
  const fork = new FakeFork();
  await assert.rejects(
    EoaSimulationSession.open(intent('simple'), { stateReader: fork, executor: fork, chainClient: fork }),
    isCode('INVALID_INTENT'),
  );
  fork.chainId = 1;
  await assert.rejects(
    EoaSimulationSession.open(intent(), { stateReader: fork, executor: fork, chainClient: fork }),
    isCode('CHAIN_MISMATCH'),
  );
  assert.deepEqual(fork.executeCalls, []);
});
