import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPublicClient, createTestClient, http } from 'viem';

import { ExecutionIntentSchema, hashExecutionIntent, type ExecutionIntent } from '../../../src/domain/execution-intent.js';
import type { SimulationReport } from '../../../src/domain/simulation-report.js';
import { cutIntent } from '../../../src/simulator/eoa/eoa-session.js';
import { createSimulatorContainer } from '../../../src/simulator/simulator.service.js';
import { createOrchestrator } from '../../../src/orchestrator/index.js';
import { configureProposeTransactionRuntime, proposeTransaction, resetProposeTransactionRuntimeForTests } from '../../../src/mcp/mcp_tools/propose_transaction.js';
import { CONTEXT, Harness } from '../../unit/orchestrator/fakes.js';
import { testConfig, testLogger } from '../../helpers.js';
import { ANVIL_BIN, RUN_SIMULATOR_E2E, freePort, startSourceChain } from './anvil.helpers.js';

// Anvil's first default account: funded with 10000 ETH on the source chain, so every fresh fork sees it funded.
const ACCOUNT = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';

function threeStepIntent(): ExecutionIntent {
  return ExecutionIntentSchema.parse({
    version: '1',
    requestId: 'session-e2e',
    chainId: 31337,
    account: { type: 'eoa', address: ACCOUNT },
    steps: [
      { kind: 'native_transfer', to: '0x2000000000000000000000000000000000000002', value: '1000', data: '0x' },
      { kind: 'native_transfer', to: '0x3000000000000000000000000000000000000003', value: '2000', data: '0x' },
      { kind: 'native_transfer', to: '0x4000000000000000000000000000000000000004', value: '3000', data: '0x' },
    ],
  });
}

/** Everything in a report except the per-run id and timing. */
function facts(report: SimulationReport) {
  const { simulationId: _id, durationMs: _duration, ...rest } = report;
  return rest;
}

test('selective preparation preserves five Anvil outcomes and rechecks the three wallet steps', {
  skip: !RUN_SIMULATOR_E2E,
  timeout: 60_000,
}, async () => {
  await withContainer(async (container) => {
    const base = threeStepIntent();
    const amounts = ['1000', '1000000000000000000000000', '2000', '1000000000000000000000000', '3000'];
    const intent = ExecutionIntentSchema.parse({
      ...base,
      steps: amounts.map((value, index) => ({
        kind: 'native_transfer', value, data: '0x',
        to: `0x${(100 + index).toString(16).padStart(40, '0')}`,
      })),
    });
    const prepare = (candidate: ExecutionIntent, denySubset = false) => {
      const harness = new Harness();
      harness.resolve = () => candidate;
      const deps = harness.dependencies();
      return createOrchestrator({
        ...deps, simulator: container.sessions,
        policyEngine: {
          ...deps.policyEngine,
          evaluatePreBatch: async (checked) => ({
            allowed: !denySubset || checked.steps.length === candidate.steps.length,
            reasonCode: 'subset_denied',
          }),
        },
      }).prepare(candidate, CONTEXT);
    };
    const { result, hostOnly } = await prepare(intent);
    assert.equal(result.status, 'awaiting_signature');
    assert.deepEqual(result.originalOutcomes?.map(({ status, executableStep }) => [status, executableStep]), [
      ['success', 1], ['rejected', null], ['success', 2], ['rejected', null], ['success', 3],
    ]);
    const subset = { ...intent, steps: [intent.steps[0]!, intent.steps[2]!, intent.steps[4]!] };
    assert.deepEqual(hostOnly.handoff?.transactionRequests.map(({ to }) => to), subset.steps.map(({ to }) => to));
    assert.equal(hostOnly.handoff?.intentHash, hashExecutionIntent(subset));
    assert.equal(hostOnly.executableReports?.at(-1)?.intentHash, hashExecutionIntent(subset));
    assert.equal(hostOnly.executableReports?.[0]?.sessionId, hostOnly.steps[0]?.report?.sessionId);

    // The earlier self-transfer contributes a cumulative notice. It is unrelated to
    // the later plain recipient, which must still make it into the replay.
    const withSelfTransfer = await prepare({
      ...intent,
      steps: [{ ...intent.steps[0]!, to: intent.account.address }, intent.steps[1]!, intent.steps[2]!],
    });
    assert.equal(withSelfTransfer.result.status, 'awaiting_signature');
    assert.ok(withSelfTransfer.hostOnly.steps[1]?.report?.notices.includes('recipient_is_self'));
    assert.deepEqual(withSelfTransfer.result.originalOutcomes?.map(({ executableStep }) => executableStep), [1, null, 2]);

    const oneSurvivor = await prepare({ ...intent, steps: [intent.steps[1]!, intent.steps[2]!, intent.steps[3]!] });
    assert.equal(oneSurvivor.result.status, 'awaiting_signature');
    assert.deepEqual(oneSurvivor.result.originalOutcomes?.map(({ executableStep }) => executableStep), [null, 1, null]);
    assert.equal(oneSurvivor.hostOnly.handoff?.transactionRequests.length, 1);
    let savedDryRun = false;
    configureProposeTransactionRuntime({
      getContext: () => CONTEXT,
      orchestrator: { prepare: () => prepare(intent) },
      record: () => assert.fail('dry runs must not go through ticket persistence'),
      saveSimulation: ({ run }) => {
        savedDryRun = true;
        assert.deepEqual(run.result.originalOutcomes, result.originalOutcomes);
        return 'dry-run';
      },
    });
    try {
      const dry = await proposeTransaction({
        mode: 'simulate', chainId: intent.chainId, account: intent.account, steps: intent.steps,
      });
      assert.equal(dry.status, 'simulation_passed');
      assert.equal('ticketId' in dry, false);
      assert.deepEqual(dry.originalOutcomes, result.originalOutcomes);
      assert.equal(savedDryRun, true);
    } finally {
      resetProposeTransactionRuntimeForTests();
    }

    const repeatedRecipients = await prepare({
      ...intent,
      steps: [
        intent.steps[1]!, { ...intent.steps[2]!, to: intent.steps[1]!.to },
        intent.steps[3]!, { ...intent.steps[4]!, to: intent.steps[3]!.to },
      ],
    });
    assert.equal(repeatedRecipients.result.status, 'awaiting_signature');
    assert.deepEqual(repeatedRecipients.result.originalOutcomes?.map(({ status, executableStep }) => [status, executableStep]), [
      ['rejected', null], ['success', 1], ['rejected', null], ['success', 2],
    ]);

    const opaque = {
      ...intent,
      steps: [{ ...intent.steps[1]!, kind: 'contract_call' as const }, intent.steps[2]!],
    };
    const recoveredFromContractCall = await prepare(opaque);
    assert.deepEqual(recoveredFromContractCall.result.originalOutcomes?.map(({ status, executableStep }) => [status, executableStep]), [
      ['rejected', null], ['success', 1],
    ]);
    assert.equal(recoveredFromContractCall.result.status, 'awaiting_signature');
    assert.equal(recoveredFromContractCall.hostOnly.handoff?.transactionRequests.length, 1);
    const allFailed = await prepare({ ...intent, steps: [intent.steps[1]!, intent.steps[3]!] });
    assert.equal(allFailed.result.status, 'simulation_failed');
    assert.deepEqual(allFailed.result.originalOutcomes?.map(({ status }) => status), ['rejected', 'rejected']);
    assert.equal(allFailed.hostOnly.handoff, undefined);
    const denied = await prepare(intent, true);
    assert.equal(denied.result.status, 'pre_policy_denied');
    assert.equal(denied.result.originalOutcomes?.length, 5);
    assert.equal(denied.hostOnly.handoff, undefined);
  });
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function withContainer(
  run: (container: Awaited<ReturnType<typeof createSimulatorContainer>>) => Promise<void>,
  setup?: (rpcUrl: string) => Promise<void>,
) {
  const source = await startSourceChain();
  let container: Awaited<ReturnType<typeof createSimulatorContainer>> | undefined;
  try {
    await setup?.(source.rpcUrl);
    const config = testConfig({
      SIMULATOR_ENABLED: 'true',
      SIMULATOR_ANVIL_BIN: ANVIL_BIN,
      SIMULATOR_FORK_URL: source.rpcUrl,
      SIMULATOR_CHAIN_ID: '31337',
      SIMULATOR_PORT: String(await freePort()),
      SIMULATOR_STARTUP_TIMEOUT_MS: '10000',
      SIMULATOR_RECEIPT_TIMEOUT_MS: '5000',
    });
    container = await createSimulatorContainer(config, testLogger(config));
    await run(container);
  } finally {
    await container?.close();
    await source.stop();
  }
}

test('delegated transfers after a failed plain transfer retain balance warnings for wallet review', {
  skip: !RUN_SIMULATOR_E2E, timeout: 60_000,
}, async () => {
  const base = threeStepIntent();
  const cleanDelegate = base.steps[1]!.to as `0x${string}`;
  const unexplainedDelegate = base.steps[2]!.to as `0x${string}`;
  const cleanCode = '0x00000000000000000000000000000000000000aa';
  const unexplainedCode = '0x00000000000000000000000000000000000000bb';
  await withContainer(async (container) => {
    const prepare = (to: string, denyReplay = false) => {
      const intent = { ...base, steps: [
        { ...base.steps[0]!, value: '1000000000000000000000000' },
        { ...base.steps[1]!, to },
      ] };
      const harness = new Harness();
      harness.resolve = () => intent;
      if (denyReplay) harness.post = () => ({ allowed: false, reasonCode: 'delegated_policy_denied' });
      return createOrchestrator({ ...harness.dependencies(), simulator: container.sessions }).prepare(intent, CONTEXT);
    };
    const clean = await prepare(cleanDelegate);
    assert.equal(clean.result.status, 'awaiting_signature');
    assert.equal(clean.result.originalOutcomes?.[1]?.executableStep, 1);
    assert.equal(clean.hostOnly.executableReports?.[0]?.checks.balanceChangesExplained, true);
    assert.equal(clean.hostOnly.handoff?.transactionRequests[0]?.to, cleanDelegate);
    const denied = await prepare(unexplainedDelegate, true);
    assert.equal(denied.result.status, 'post_policy_denied');
    assert.equal(denied.hostOnly.handoff, undefined);

    const unexplained = await prepare(unexplainedDelegate);
    assert.equal(unexplained.result.status, 'awaiting_signature');
    assert.equal(unexplained.result.originalOutcomes?.[0]?.executableStep, null);
    assert.equal(unexplained.result.originalOutcomes?.[1]?.status, 'success');
    assert.equal(unexplained.result.originalOutcomes?.[1]?.executableStep, 1);
    assert.equal(unexplained.hostOnly.handoff?.transactionRequests.length, 1);
    assert.equal(unexplained.hostOnly.handoff?.transactionRequests[0]?.to, unexplainedDelegate);
    assert.equal(unexplained.hostOnly.simulation?.simulation.balanceChangesExplained, false);
    assert.ok(unexplained.hostOnly.simulation?.simulation.notices.includes('balance_changes_unexplained'));
  }, async (rpcUrl) => {
    const client = createTestClient({ mode: 'anvil', transport: http(rpcUrl) });
    await client.setCode({ address: cleanCode, bytecode: '0x00' });
    // This implementation returns the delegated wallet's balance to the sender.
    await client.setCode({ address: unexplainedCode, bytecode: `0x73${ACCOUNT.slice(2)}ff` });
    await client.setCode({ address: cleanDelegate, bytecode: `0xef0100${cleanCode.slice(2)}` });
    await client.setCode({ address: unexplainedDelegate, bytecode: `0xef0100${unexplainedCode.slice(2)}` });
  });
});

test('a mined revert rolls back its gas and nonce while retaining earlier successes', {
  skip: !RUN_SIMULATOR_E2E, timeout: 60_000,
}, async () => {
  const intent = threeStepIntent();
  const reverting = intent.steps[1]!.to as `0x${string}`;
  await withContainer(async (container) => {
    const session = await container.sessions.openSession(intent);
    try {
      const client = createPublicClient({ transport: http(`http://127.0.0.1:${session.fork!.port}`) });
      const first = await session.runStep(1, true);
      const nonce = await client.getTransactionCount({ address: ACCOUNT });
      const failure = await session.runStep(2, true);
      assert.equal(failure.steps[1]?.status, 'reverted');
      assert.ok(BigInt(failure.steps[1]!.gasUsed) > 0n);
      assert.equal(await client.getTransactionCount({ address: ACCOUNT }), nonce);
      assert.equal(await client.getBalance({ address: ACCOUNT }), BigInt(first.accountState.native.after));
      const last = await session.runStep(3, true);
      assert.equal(last.steps[2]?.status, 'success');
      assert.equal(last.checks.balanceChangesExplained, true);
      assert.equal(await client.getTransactionCount({ address: ACCOUNT }), nonce + 1);
    } finally {
      await session.close();
    }
  }, async (rpcUrl) => {
    await createTestClient({ mode: 'anvil', transport: http(rpcUrl) }).setCode({
      address: reverting, bytecode: '0x60006000fd',
    });
  });
});

test('a session step report matches simulate() facts and binds to full intentHash and sessionId', {
  skip: !RUN_SIMULATOR_E2E,
  timeout: 60_000,
}, async () => {
  await withContainer(async (container) => {
    const intent = threeStepIntent();
    const expectedIntentHash = hashExecutionIntent(intent);
    const session = await container.sessions.openSession(intent);
    try {
      for (const stepIndex of [1, 2, 3]) {
        const fromSession = await session.runStep(stepIndex);
        const fromSimulate = await container.simulator.simulate(cutIntent(intent, stepIndex));
        assert.equal(fromSession.intentHash, expectedIntentHash, `step ${stepIndex} intentHash`);
        assert.ok(typeof fromSession.sessionId === 'string' && fromSession.sessionId.length > 0, `step ${stepIndex} sessionId`);
        const { intentHash: _sh, sessionId: _sid, ...sessionFacts } = facts(fromSession);
        const { intentHash: _ih, sessionId: _isid, ...simFacts } = facts(fromSimulate);
        assert.deepEqual(sessionFacts, simFacts, `step ${stepIndex}`);
        assert.equal(fromSession.outcome.allSucceeded, true);
        assert.equal(fromSession.checks.balanceChangesExplained, true);
      }
    } finally {
      await session.close();
    }
  });
});

test('concurrent sessions run on separate forks that are killed on close', {
  skip: !RUN_SIMULATOR_E2E,
  timeout: 60_000,
}, async () => {
  await withContainer(async (container) => {
    const [first, second] = await Promise.all([
      container.sessions.openSession(threeStepIntent()),
      container.sessions.openSession(threeStepIntent()),
    ]);
    const pids = (container.sessions as unknown as { pids(): number[] }).pids();
    assert.equal(pids.length, 2);
    assert.notEqual(pids[0], pids[1]);

    // Step 1 on the first fork must not change what the second fork sees.
    const firstReport = await first.runStep(1);
    const secondReport = await second.runStep(1);
    assert.deepEqual(firstReport.accountState, secondReport.accountState);

    await Promise.all([first.close(), second.close()]);
    assert.equal(container.sessionStatus().activeSessions, 0);
    for (const pid of pids) assert.equal(isAlive(pid), false, `fork ${pid} still running`);
  });
});
