import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Address, Hash } from 'viem';

import { createOrchestrator } from '../../../src/orchestrator/orchestrator.js';
import type {
  AccessLayer,
  ApprovalManager,
  HostContext,
  PolicyEngine,
  Resolver,
  SessionSimulatorPort,
  UnresolvedExecutionIntent,
  WalletExecutionAdapter,
} from '../../../src/orchestrator/orchestrator.types.js';
import { EoaSimulationSession } from '../../../src/simulator/eoa/eoa-session.js';
import type { EoaStepExecution } from '../../../src/simulator/eoa/eoa-executor.js';
import { ForkSessionPool, type ForkSession } from '../../../src/simulator/session-pool.js';
import { SimulatorError } from '../../../src/simulator/simulator.errors.js';
import { hashExecutionIntent, type ExecutionIntent } from '../../../src/domain/execution-intent.js';
import type { ObservedAccountState } from '../../../src/simulator/state-cache.js';

const ACCOUNT = '0x1111111111111111111111111111111111111111' as Address;
const GOOD_A = '0x2222222222222222222222222222222222222222' as Address;
const GOOD_B = '0x3333333333333333333333333333333333333333' as Address;
const FAIL_ADDR = '0x4444444444444444444444444444444444444444' as Address;
const BLOCKED_ADDR = '0x5555555555555555555555555555555555555555' as Address;
const TOKEN_ADDR = '0x6666666666666666666666666666666666666666' as Address;

const CONTEXT: HostContext = { userId: 'u1', sessionId: 's1', walletAddress: ACCOUNT, chainId: 1 };

interface ForkMetrics {
  processCreations: number;
  txExecutions: number;
  snapshotsCreated: number;
  restorations: number;
  executedTargets: string[];
  closedPids: number[];
  forksByRequest: Map<string, { pid: number; port: number }[]>;
  elapsedMs: number;
}

/**
 * Stateful in-memory EVM fork that models:
 * - Anvil snapshot consumption on evm_revert (and descendant invalidation)
 * - Live nonce and ETH/token balance mutations
 * - Deterministic reverts on FAIL_ADDR
 */
function createStatefulHarness(options: {
  enableRewind: boolean;
  failRestoreOnSnapshot?: number;
  stepDelayMs?: number;
  stepTimeoutMs?: number;
  maxGasLimit?: bigint;
}) {
  const metrics: ForkMetrics = {
    processCreations: 0,
    txExecutions: 0,
    snapshotsCreated: 0,
    restorations: 0,
    executedTargets: [],
    closedPids: [],
    forksByRequest: new Map(),
    elapsedMs: 0,
  };

  interface SnapshotState {
    nonce: number;
    ethBalance: bigint;
    tokenBalance: bigint;
  }

  const pool = new ForkSessionPool(
    async () => {
      metrics.processCreations += 1;
      let nextSnapId = 1;
      let state: SnapshotState = { nonce: 7, ethBalance: 10_000_000_000_000_000_000n, tokenBalance: 500n };
      const snapshots = new Map<`0x${string}`, SnapshotState>();
      const snapshotOrder: `0x${string}`[] = [];

      return {
        pid: 1000 + metrics.processCreations,
        port: 8545 + metrics.processCreations,
        async openSession(intent: ExecutionIntent): Promise<ForkSession> {
          const inner = await EoaSimulationSession.open(intent, {
            checkpoint: {
              async snapshot() {
                metrics.snapshotsCreated += 1;
                const id = `0x${(nextSnapId++).toString(16)}` as `0x${string}`;
                snapshots.set(id, { ...state });
                snapshotOrder.push(id);
                return id;
              },
              async revert(id) {
                metrics.restorations += 1;
                if (options.failRestoreOnSnapshot && metrics.restorations >= options.failRestoreOnSnapshot) {
                  throw new SimulatorError('RESTORE_FAILED', 'restore', 'Simulated restore failure.');
                }
                const saved = snapshots.get(id);
                if (!saved) {
                  throw new SimulatorError('RESTORE_FAILED', 'restore', `Consumed or invalid snapshot ${id}`);
                }
                state = { ...saved };
                // Anvil consumes `id` and invalidates all snapshots created after `id`.
                const pos = snapshotOrder.indexOf(id);
                for (const obsolete of snapshotOrder.splice(pos)) {
                  snapshots.delete(obsolete);
                }
              },
            },
            stateReader: {
              async read(_intent, readOpts): Promise<ObservedAccountState> {
                const snap = readOpts?.stage === 'before_state'
                  ? { nonce: 7, ethBalance: 10_000_000_000_000_000_000n, tokenBalance: 500n }
                  : state;
                return {
                  blockNumber: 100n,
                  account: ACCOUNT,
                  nativeBalance: snap.ethBalance,
                  nonce: snap.nonce,
                  tokens: [{ token: TOKEN_ADDR, symbol: 'TKN', decimals: 18, balance: snap.tokenBalance }],
                  code: [],
                };
              },
            },
            executor: {
              async executeStep(stepIntent, stepIndex): Promise<EoaStepExecution> {
                if (options.stepDelayMs) {
                  await new Promise((r) => setTimeout(r, options.stepDelayMs));
                }
                const step = stepIntent.steps[stepIndex - 1]!;
                metrics.txExecutions += 1;
                metrics.executedTargets.push(`${step.kind}:${step.to}`);
                const gasUsed = 21_000n;
                const effectiveGasPrice = 1_000_000_000n;
                const gasCost = gasUsed * effectiveGasPrice;

                if (step.nonce !== undefined && BigInt(step.nonce) !== BigInt(state.nonce)) {
                  return { index: stepIndex, kind: step.kind, status: 'rejected', reasonCode: 'nonce_mismatch', durationMs: 1 };
                }
                if (step.to.toLowerCase() === FAIL_ADDR.toLowerCase()) {
                  return {
                    index: stepIndex,
                    kind: step.kind,
                    status: 'reverted',
                    reasonCode: 'execution_reverted',
                    txHash: `0x${stepIndex.toString(16).padStart(64, '0')}` as Hash,
                    gasUsed,
                    effectiveGasPrice,
                    gasLimit: gasUsed,
                    maxFeePerGas: effectiveGasPrice,
                    maxPriorityFeePerGas: 0n,
                    durationMs: 1,
                  };
                }

                const value = BigInt(step.value);
                state.nonce += 1;
                state.ethBalance -= value + gasCost;
                const transfers = value > 0n
                  ? [{ kind: 'native' as const, from: ACCOUNT, to: step.to, value }]
                  : [];
                return {
                  index: stepIndex,
                  kind: step.kind,
                  status: 'success',
                  reasonCode: null,
                  txHash: `0x${stepIndex.toString(16).padStart(64, 'a')}` as Hash,
                  gasUsed,
                  effectiveGasPrice,
                  gasLimit: gasUsed,
                  maxFeePerGas: effectiveGasPrice,
                  maxPriorityFeePerGas: 0n,
                  transfers,
                  durationMs: 1,
                };
              },
            },
            chainClient: {
              getChainId: async () => 1,
              getBlock: async () => ({ baseFeePerGas: 1_000_000_000n }),
            },
          });

          if (!options.enableRewind) {
            // Force legacy full-replay path by hiding rewindTo.
            return {
              get stepCount() { return inner.stepCount; },
              get sessionId() { return inner.sessionId; },
              runStep: (idx, rb, ret) => inner.runStep(idx, rb, ret),
              markClosed: () => inner.markClosed(),
            };
          }
          return inner;
        },
        close: async () => { metrics.closedPids.push(1000 + metrics.processCreations); },
      };
    },
    {
      maxSessions: 2,
      acquireTimeoutMs: 500,
      stepTimeoutMs: options.stepTimeoutMs ?? 2_000,
      sessionTimeoutMs: 10_000,
      maxStartFailures: 2,
      startFailureWindowMs: 5_000,
    },
  );

  const resolver: Resolver = {
    materializeExecutionIntent: async (intent) => intent as ExecutionIntent,
  };
  const accessLayer: AccessLayer = {
    checkStep: async () => ({ allowed: true }),
  };
  const policyEngine: PolicyEngine = {
    evaluatePreBatch: async () => ({ allowed: true }),
    evaluatePreSimulation: async ({ stepIndex, resolvedIntent }) => {
      const step = resolvedIntent.steps[stepIndex - 1]!;
      if (step.to.toLowerCase() === BLOCKED_ADDR.toLowerCase()) {
        return { allowed: false, reasonCode: 'recipient_blocked', message: 'Blocked recipient', policyId: 1 };
      }
      return { allowed: true, intentHash: hashExecutionIntent(resolvedIntent) };
    },
    evaluatePostSimulation: async ({ report }) => {
      if (options.maxGasLimit !== undefined && BigInt(report.gas.maximum) > options.maxGasLimit) {
        return { allowed: false, reasonCode: 'gas_limit_exceeded', message: 'Too much gas', policyId: 2 };
      }
      return { allowed: true };
    },
  };
  const approvalManager: ApprovalManager = {
    requestApproval: async () => { throw new Error('approval should not run in prepare()'); },
  };
  const walletExecutionAdapter: WalletExecutionAdapter = {
    execute: async () => { throw new Error('wallet should not run in prepare()'); },
  };

  const simulator: SessionSimulatorPort = {
    openSession: async (intent) => {
      const s = await pool.openSession(intent);
      const list = metrics.forksByRequest.get(intent.requestId) ?? [];
      if (s.fork?.pid !== undefined) list.push({ pid: s.fork.pid, port: s.fork.port });
      metrics.forksByRequest.set(intent.requestId, list);
      return s;
    },
  };

  const orchestrator = createOrchestrator({
    resolver,
    accessLayer,
    policyEngine,
    simulator,
    approvalManager,
    walletExecutionAdapter,
    logger: null,
  });

  return { orchestrator, pool, metrics };
}

function makeIntent(steps: Array<Omit<ExecutionIntent['steps'][number], 'data'> & { data?: `0x${string}` }>): UnresolvedExecutionIntent {
  return {
    version: '1',
    requestId: 'req-inc-1',
    chainId: 1,
    account: { type: 'eoa', address: ACCOUNT },
    steps: steps.map((s) => ({ data: '0x', ...s })),
  };
}

test('parity & instrumentation: incremental snapshot execution matches full replay with 1 fork and zero prefix re-executions', async () => {
  const intent = makeIntent([
    { kind: 'native_transfer', to: GOOD_A, value: '1000000000000000' }, // 1: survives
    { kind: 'native_transfer', to: FAIL_ADDR, value: '2000000000000000' }, // 2: reverts -> dropped
    { kind: 'native_transfer', to: GOOD_B, value: '3000000000000000', dependsOn: [2] }, // 3: transitive dependency -> dropped
    { kind: 'native_transfer', to: FAIL_ADDR, value: '4000000000000000' }, // 4: eligible revert -> dropped
    { kind: 'native_transfer', to: GOOD_B, value: '5000000000000000' }, // 5: survives
  ]);

  const inc = createStatefulHarness({ enableRewind: true });
  const t0 = performance.now();
  const incRun = await inc.orchestrator.prepare(intent, CONTEXT);
  inc.metrics.elapsedMs = Math.round((performance.now() - t0) * 100) / 100;

  const full = createStatefulHarness({ enableRewind: false });
  const t1 = performance.now();
  const fullRun = await full.orchestrator.prepare(intent, CONTEXT);
  full.metrics.elapsedMs = Math.round((performance.now() - t1) * 100) / 100;

  if (incRun.result.status !== 'awaiting_signature') assert.fail(JSON.stringify({ result: incRun.result, err: String(incRun.hostOnly.error) }));
  assert.equal(fullRun.result.status, 'awaiting_signature');

  // Exact parity on result, handoff hash, transaction requests, and simulation summary.
  assert.deepEqual(incRun.result.droppedSteps, fullRun.result.droppedSteps);
  assert.equal(incRun.result.stepCount, 2);
  assert.equal(incRun.hostOnly.handoff?.intentHash, fullRun.hostOnly.handoff?.intentHash);
  assert.deepEqual(incRun.hostOnly.handoff?.transactionRequests, fullRun.hostOnly.handoff?.transactionRequests);
  assert.deepEqual(incRun.hostOnly.simulation?.gas, fullRun.hostOnly.simulation?.gas);
  assert.deepEqual(incRun.hostOnly.simulation?.accountState, fullRun.hostOnly.simulation?.accountState);
  assert.deepEqual(incRun.hostOnly.simulation?.steps.map((s) => ({ status: s.status, gasUsed: s.gasUsed, transfers: s.transfers })),
    fullRun.hostOnly.simulation?.steps.map((s) => ({ status: s.status, gasUsed: s.gasUsed, transfers: s.transfers })));

  // Incremental uses 1 Anvil process, 4 tx executions (steps 1, 2, 4, 5), 2 restorations, and zero prefix re-executions.
  assert.equal(inc.metrics.processCreations, 1);
  assert.equal(inc.metrics.txExecutions, 4);
  assert.equal(inc.metrics.restorations, 2);
  assert.ok(inc.metrics.snapshotsCreated >= 4);
  assert.equal(full.metrics.processCreations, 3);
  assert.equal(full.metrics.txExecutions, 6);
  assert.equal(inc.pool.status().activeSessions, 0);

  // Verify final candidate intentHash matches the final executable report's intentHash.
  const finalCandidateHash = inc.hostOnly?.handoff?.intentHash ?? incRun.hostOnly.handoff!.intentHash;
  assert.equal(incRun.hostOnly.executableReports?.at(-1)?.intentHash, finalCandidateHash);
});

test('blocked recipient is excluded while independent transfers retain their original positions', async () => {
  const intent = makeIntent([
    { kind: 'native_transfer', to: GOOD_A, value: '1000000000000000' },
    { kind: 'native_transfer', to: BLOCKED_ADDR, value: '2000000000000000' },
    { kind: 'native_transfer', to: GOOD_B, value: '3000000000000000' },
  ]);
  const { orchestrator, metrics, pool } = createStatefulHarness({ enableRewind: true });
  const run = await orchestrator.prepare(intent, CONTEXT);
  assert.equal(run.result.status, 'awaiting_signature');
  if (run.result.status !== 'awaiting_signature') return;
  assert.equal(run.result.stepCount, 2);
  assert.deepEqual(run.hostOnly.handoff?.plan.keptSteps, [1, 3]);
  assert.deepEqual(run.hostOnly.handoff?.plan.droppedSteps.map(({ stepIndex, reasonCode }) => ({ stepIndex, reasonCode })),
    [{ stepIndex: 2, reasonCode: 'recipient_blocked' }]);
  assert.deepEqual(run.hostOnly.handoff?.transactionRequests.map((request) => request.to), [GOOD_A, GOOD_B]);
  assert.equal(metrics.restorations, 1);
  assert.equal(pool.status().activeSessions, 0);
});

test('trailing failure preserves all prefix steps with zero suffix re-executions and valid final hash', async () => {
  const intent = makeIntent([
    { kind: 'native_transfer', to: GOOD_A, value: '1000000000000000' },
    { kind: 'native_transfer', to: GOOD_B, value: '2000000000000000' },
    { kind: 'native_transfer', to: FAIL_ADDR, value: '3000000000000000' },
  ]);

  const { orchestrator, metrics, pool } = createStatefulHarness({ enableRewind: true });
  const run = await orchestrator.prepare(intent, CONTEXT);
  assert.equal(run.result.status, 'awaiting_signature');
  assert.equal(run.result.stepCount, 2);
  assert.equal(metrics.processCreations, 1);
  assert.equal(metrics.txExecutions, 3); // step 1, step 2, step 3 (failed) -> rewind to 2, no re-run of step 2!
  assert.equal(metrics.restorations, 1);
  assert.equal(pool.status().activeSessions, 0);
  assert.equal(run.hostOnly.executableReports?.at(-1)?.intentHash, run.hostOnly.handoff?.intentHash);
});

test('plan-wide post-policy denial terminates preparation without selective recovery', async () => {
  const intent = makeIntent([
    { kind: 'native_transfer', to: GOOD_A, value: '1000000000000000' },
    { kind: 'native_transfer', to: GOOD_B, value: '2000000000000000' },
  ]);
  const { orchestrator, metrics, pool } = createStatefulHarness({ enableRewind: true, maxGasLimit: 10_000n });
  const run = await orchestrator.prepare(intent, CONTEXT);
  assert.equal(run.result.status, 'post_policy_denied');
  assert.equal(metrics.restorations, 0);
  assert.equal(pool.status().activeSessions, 0);
});

test('restoration failure and step timeout destroy the session and fail closed', async () => {
  const intent = makeIntent([
    { kind: 'native_transfer', to: GOOD_A, value: '1000000000000000' },
    { kind: 'native_transfer', to: FAIL_ADDR, value: '2000000000000000' },
    { kind: 'native_transfer', to: GOOD_B, value: '3000000000000000' },
  ]);

  const restoreFail = createStatefulHarness({ enableRewind: true, failRestoreOnSnapshot: 1 });
  const r1 = await restoreFail.orchestrator.prepare(intent, CONTEXT);
  assert.equal(r1.result.status, 'simulation_failed');
  assert.equal((r1.result as { errorCode: string | null }).errorCode, 'RESTORE_FAILED');
  assert.equal(restoreFail.pool.status().activeSessions, 0);

  const timedOut = createStatefulHarness({ enableRewind: true, stepDelayMs: 60, stepTimeoutMs: 20 });
  const r2 = await timedOut.orchestrator.prepare(intent, CONTEXT);
  assert.equal(r2.result.status, 'simulation_failed');
  assert.equal((r2.result as { errorCode: string | null }).errorCode, 'SIMULATION_TIMEOUT');
  assert.equal(timedOut.pool.status().activeSessions, 0);
});

test('explicit nonces and contract deployments never trigger selective recovery', async () => {
  const pinnedNonce = makeIntent([
    { kind: 'native_transfer', to: GOOD_A, value: '1000', nonce: '7' },
    { kind: 'native_transfer', to: FAIL_ADDR, value: '1000', nonce: '8' },
  ]);
  const h1 = createStatefulHarness({ enableRewind: true });
  const r1 = await h1.orchestrator.prepare(pinnedNonce, CONTEXT);
  assert.equal(r1.result.status, 'simulation_failed');
  assert.equal(h1.metrics.restorations, 0);
  assert.equal(h1.pool.status().activeSessions, 0);

  const deploy = makeIntent([
    { kind: 'contract_deploy', to: '0x4e59b44847b379578588920ca78fbf26c0b4956c', value: '0', data: `0x${'00'.repeat(32)}6000` },
    { kind: 'native_transfer', to: FAIL_ADDR, value: '1000' },
  ]);
  const h2 = createStatefulHarness({ enableRewind: true });
  const r2 = await h2.orchestrator.prepare(deploy, CONTEXT);
  assert.equal(r2.result.status, 'simulation_failed');
  assert.equal(h2.metrics.restorations, 0);
  assert.equal(h2.pool.status().activeSessions, 0);
});

test('concurrent prompts get distinct PIDs/ports, retain them across recovery, isolate state, and terminate forks', async () => {
  const { orchestrator, metrics, pool } = createStatefulHarness({ enableRewind: true, stepDelayMs: 10 });
  const req1: UnresolvedExecutionIntent = {
    version: '1',
    requestId: 'req-conv-1',
    chainId: 1,
    account: { type: 'eoa', address: ACCOUNT },
    steps: [
      { kind: 'native_transfer', to: GOOD_A, value: '1000000000000000', data: '0x' },
      { kind: 'native_transfer', to: FAIL_ADDR, value: '2000000000000000', data: '0x' },
      { kind: 'native_transfer', to: GOOD_B, value: '3000000000000000', data: '0x' },
    ],
  };
  const req2: UnresolvedExecutionIntent = {
    version: '1',
    requestId: 'req-conv-2',
    chainId: 1,
    account: { type: 'eoa', address: ACCOUNT },
    steps: [
      { kind: 'native_transfer', to: GOOD_B, value: '4000000000000000', data: '0x' },
    ],
  };

  const [run1, run2] = await Promise.all([
    orchestrator.prepare(req1, { ...CONTEXT, sessionId: 'conv-1' }),
    orchestrator.prepare(req2, { ...CONTEXT, sessionId: 'conv-2' }),
  ]);

  assert.equal(run1.result.status, 'awaiting_signature');
  assert.equal(run2.result.status, 'awaiting_signature');

  const forks1 = metrics.forksByRequest.get('req-conv-1') ?? [];
  const forks2 = metrics.forksByRequest.get('req-conv-2') ?? [];
  assert.equal(forks1.length, 1);
  assert.equal(forks2.length, 1);
  assert.notEqual(forks1[0]!.pid, forks2[0]!.pid);
  assert.notEqual(forks1[0]!.port, forks2[0]!.port);

  // Only 2 Anvil processes created across both concurrent requests (1 each, retained across recovery in req1).
  assert.equal(metrics.processCreations, 2);
  // req1 had 3 tx executions (step1, step2-fail, step3-after-rewind); req2 had 1 tx execution = 4 total.
  assert.equal(metrics.txExecutions, 4);
  assert.equal(metrics.restorations, 1);

  // State is isolated per fork: req2 starts from the same 10 ETH initial balance, unaffected by req1's 1+3 mETH transfers.
  const nat1 = run1.hostOnly.steps.at(-1)?.report?.accountState.native;
  const nat2 = run2.hostOnly.steps.at(-1)?.report?.accountState.native;
  assert.equal(nat1?.before, '10000000000000000000');
  assert.equal(nat2?.before, '10000000000000000000');
  assert.notEqual(nat1?.after, nat2?.after);

  // Both forks terminated after completion.
  assert.equal(pool.status().activeSessions, 0);
  assert.deepEqual(pool.pids(), []);
  assert.equal(metrics.closedPids.length, 2);
});
