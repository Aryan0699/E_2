import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ExecutionIntentSchema,
  SimulatorError,
  SupervisedSimulator,
  type ExecutionIntent,
  type SimulationReport,
  type SimulatorRuntime,
  type SimulatorSupervisorEvent,
  type SupervisedSimulatorOptions,
} from '../../../src/simulator/index.js';

const intent = ExecutionIntentSchema.parse({
  version: '1',
  requestId: 'supervised-1',
  chainId: 31337,
  account: { type: 'eoa', address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' },
  steps: [{ kind: 'native_transfer', to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', value: '1', data: '0x' }],
});

type Behaviour = 'ok' | 'hang' | 'restore_failed';

class FakeRuntime implements SimulatorRuntime {
  readonly rpcUrl = 'http://127.0.0.1:8546';
  healthy = true;
  closed = false;
  behaviour: Behaviour = 'ok';
  calls = 0;

  constructor(readonly pid: number) {}

  readonly simulator = {
    simulate: async (value: ExecutionIntent): Promise<SimulationReport> => {
      this.calls += 1;
      if (this.behaviour === 'hang') return new Promise<SimulationReport>(() => undefined);
      if (this.behaviour === 'restore_failed') {
        throw new SimulatorError('RESTORE_FAILED', 'restore', 'The simulator could not restore the Anvil fork state.');
      }
      return { requestId: value.requestId, simulationId: `sim-${this.pid}` } as SimulationReport;
    },
  };

  isHealthy(): boolean {
    return this.healthy && !this.closed;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function setup(overrides: Partial<SupervisedSimulatorOptions> = {}, failStarts = 0) {
  const runtimes: FakeRuntime[] = [];
  const events: SimulatorSupervisorEvent[] = [];
  const sleeps: number[] = [];
  let clock = 1_000;
  let failuresLeft = failStarts;
  const supervisor = new SupervisedSimulator(async () => {
    if (failuresLeft > 0) {
      failuresLeft -= 1;
      throw new Error('anvil exited with private details');
    }
    const runtime = new FakeRuntime(runtimes.length + 1);
    runtimes.push(runtime);
    return runtime;
  }, {
    timeoutMs: 30,
    maxRestarts: 3,
    restartWindowMs: 60_000,
    restartBackoffMs: 100,
    now: () => clock,
    sleep: async (milliseconds) => {
      sleeps.push(milliseconds);
    },
    onEvent: (event) => events.push(event),
    ...overrides,
  });
  return {
    supervisor,
    runtimes,
    events,
    sleeps,
    advance: (milliseconds: number) => {
      clock += milliseconds;
    },
  };
}

test('reuses one healthy fork across simulations', async () => {
  const { supervisor, runtimes } = setup();
  await supervisor.start();
  await supervisor.simulate(intent);
  await supervisor.simulate(intent);
  assert.equal(runtimes.length, 1);
  assert.equal(runtimes[0]?.calls, 2);
  assert.equal(supervisor.status().state, 'ready');
});

test('a timeout fails the call, discards the fork, and the next call gets a fresh one', async () => {
  const { supervisor, runtimes, events, sleeps } = setup();
  await supervisor.start();
  runtimes[0]!.behaviour = 'hang';

  await assert.rejects(
    supervisor.simulate(intent),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'SIMULATION_TIMEOUT'
      && error.retryable,
  );
  assert.equal(runtimes[0]?.closed, true);

  const report = await supervisor.simulate(intent);
  assert.equal(report.simulationId, 'sim-2');
  assert.deepEqual(sleeps, [100]);
  assert.deepEqual(events.map((event) => event.type), ['started', 'discarded', 'started']);
  assert.deepEqual(events[1], { type: 'discarded', reason: 'timeout' });
});

test('a failed snapshot restore is reported and the fork is replaced', async () => {
  const { supervisor, runtimes } = setup();
  await supervisor.start();
  runtimes[0]!.behaviour = 'restore_failed';

  await assert.rejects(
    supervisor.simulate(intent),
    (error: unknown) => error instanceof SimulatorError && error.code === 'RESTORE_FAILED',
  );
  assert.equal((await supervisor.simulate(intent)).simulationId, 'sim-2');
  assert.equal(runtimes[0]?.closed, true);
});

test('a crashed fork is replaced before the next simulation', async () => {
  const { supervisor, runtimes } = setup();
  await supervisor.start();
  runtimes[0]!.healthy = false;

  assert.equal((await supervisor.simulate(intent)).simulationId, 'sim-2');
  assert.equal(runtimes[0]?.calls, 0);
});

test('concurrent callers share one restart', async () => {
  const { supervisor, runtimes } = setup();
  await supervisor.start();
  runtimes[0]!.healthy = false;

  const reports = await Promise.all([1, 2, 3].map(() => supervisor.simulate(intent)));
  assert.equal(runtimes.length, 2);
  assert.deepEqual(reports.map((report) => report.simulationId), ['sim-2', 'sim-2', 'sim-2']);
});

test('restarts back off and stop at the limit until the window passes', async () => {
  const { supervisor, runtimes, events, sleeps, advance } = setup();
  await supervisor.start();
  for (let restart = 0; restart < 3; restart += 1) {
    runtimes.at(-1)!.healthy = false;
    await supervisor.simulate(intent);
  }
  assert.deepEqual(sleeps, [100, 200, 400]);

  runtimes.at(-1)!.healthy = false;
  await assert.rejects(
    supervisor.simulate(intent),
    (error: unknown) => error instanceof SimulatorError && error.code === 'FORK_START_FAILED',
  );
  assert.equal(runtimes.length, 4, 'no new fork while the limit is reached');
  assert.equal(events.at(-1)?.type, 'restart_limit_reached');
  assert.equal(supervisor.status().state, 'failed');

  advance(60_001);
  assert.equal((await supervisor.simulate(intent)).simulationId, 'sim-5');
});

test('a fork that fails to start surfaces a safe error and is retried on the next call', async () => {
  const { supervisor } = setup({}, 1);
  await assert.rejects(
    supervisor.start(),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'FORK_START_FAILED'
      && !JSON.stringify(error.toPayload()).includes('private'),
  );
  assert.equal(supervisor.status().state, 'failed');
  assert.equal((await supervisor.simulate(intent)).simulationId, 'sim-1');
});

test('malformed input is rejected without starting or restarting a fork', async () => {
  const { supervisor, runtimes } = setup();
  await assert.rejects(
    supervisor.simulate({ version: '1' } as never),
    (error: unknown) => error instanceof SimulatorError && error.code === 'INVALID_INTENT',
  );
  assert.equal(runtimes.length, 0);
});

test('close stops the fork and rejects later simulations', async () => {
  const { supervisor, runtimes } = setup();
  await supervisor.start();
  await supervisor.close();
  assert.equal(runtimes[0]?.closed, true);
  assert.equal(supervisor.status().state, 'closed');
  await assert.rejects(
    supervisor.simulate(intent),
    (error: unknown) => error instanceof SimulatorError && error.code === 'SIMULATION_ABORTED',
  );
});
