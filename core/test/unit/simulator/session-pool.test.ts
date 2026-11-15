import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ExecutionIntentSchema,
  ForkSessionPool,
  SimulatorError,
  type ExecutionIntent,
  type ForkSession,
  type SessionForkRuntime,
  type SessionPoolEvent,
  type SessionPoolOptions,
  type SimulationReport,
} from '../../../src/simulator/index.js';

function intent(accountType: 'eoa' | 'simple' = 'eoa'): ExecutionIntent {
  return ExecutionIntentSchema.parse({
    version: '1',
    requestId: 'pool-1',
    chainId: 31337,
    account: { type: accountType, address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' },
    steps: [
      { kind: 'native_transfer', to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', value: '1', data: '0x' },
      { kind: 'native_transfer', to: '0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC', value: '1', data: '0x' },
    ],
  });
}

class FakeRuntime implements SessionForkRuntime {
  closed = false;
  hangOpen = false;
  hangStep: number | undefined;
  markedClosed = false;
  readonly steps: number[] = [];

  readonly port: number;

  constructor(readonly pid: number) {
    this.port = 40_000 + pid;
  }

  async openSession(): Promise<ForkSession> {
    if (this.hangOpen) return new Promise<ForkSession>(() => undefined);
    return {
      stepCount: 2,
      runStep: async (stepIndex: number) => {
        this.steps.push(stepIndex);
        if (this.hangStep === stepIndex) return new Promise<SimulationReport>(() => undefined);
        return { simulationId: `sim-${this.pid}-${stepIndex}` } as SimulationReport;
      },
      markClosed: () => {
        this.markedClosed = true;
      },
    };
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function setup(overrides: Partial<SessionPoolOptions> = {}, failStarts = 0) {
  const runtimes: FakeRuntime[] = [];
  const events: SessionPoolEvent[] = [];
  let failuresLeft = failStarts;
  let nextPid = 100;
  let onStart: (runtime: FakeRuntime) => void = () => undefined;
  const pool = new ForkSessionPool(async () => {
    if (failuresLeft > 0) {
      failuresLeft -= 1;
      throw new Error('anvil missing');
    }
    const runtime = new FakeRuntime(nextPid++);
    onStart(runtime);
    runtimes.push(runtime);
    return runtime;
  }, {
    maxSessions: 2,
    acquireTimeoutMs: 50,
    stepTimeoutMs: 50,
    sessionTimeoutMs: 5_000,
    maxStartFailures: 2,
    startFailureWindowMs: 60_000,
    onEvent: (event) => events.push(event),
    ...overrides,
  });
  return {
    pool,
    runtimes,
    events,
    setOnStart: (callback: (runtime: FakeRuntime) => void) => {
      onStart = callback;
    },
  };
}

function isCode(code: string) {
  return (error: unknown) => error instanceof SimulatorError && error.code === code;
}

test('every session gets its own fork, destroyed on close', async () => {
  const { pool, runtimes, events } = setup();
  const first = await pool.openSession(intent());
  const second = await pool.openSession(intent());

  assert.equal(runtimes.length, 2);
  assert.notEqual(runtimes[0]?.pid, runtimes[1]?.pid);
  assert.deepEqual(pool.pids().sort(), [100, 101]);
  assert.deepEqual(
    events.filter((event) => event.type === 'session_opened'),
    [{ type: 'session_opened', pid: 100, port: 40_100 }, { type: 'session_opened', pid: 101, port: 40_101 }],
  );

  assert.deepEqual(first.fork, { pid: 100, port: 40_100 });
  assert.deepEqual(second.fork, { pid: 101, port: 40_101 });

  const report = await first.runStep(1);
  assert.equal(report.simulationId, 'sim-100-1');
  assert.deepEqual(runtimes[1]?.steps, [], 'sessions never share a fork');

  await first.close();
  await first.close();
  assert.equal(runtimes[0]?.closed, true);
  assert.equal(runtimes[0]?.markedClosed, true);
  assert.deepEqual(pool.pids(), [101]);
  await assert.rejects(first.runStep(2), isCode('SESSION_INVALID'));

  await second.close();
  assert.equal(pool.status().activeSessions, 0);
});

test('rejects invalid and smart-account intents before starting a fork', async () => {
  const { pool, runtimes } = setup();
  await assert.rejects(pool.openSession({ version: '1' } as never), isCode('INVALID_INTENT'));
  await assert.rejects(pool.openSession(intent('simple')), isCode('INVALID_INTENT'));
  assert.equal(runtimes.length, 0);
});

test('waits for a free slot, then fails closed with SIMULATOR_BUSY', async () => {
  const { pool, runtimes, events } = setup({ maxSessions: 1, acquireTimeoutMs: 30 });
  const first = await pool.openSession(intent());

  await assert.rejects(pool.openSession(intent()), isCode('SIMULATOR_BUSY'));
  assert.equal(runtimes.length, 1);
  assert.ok(events.some((event) => event.type === 'busy'));

  const waiting = pool.openSession(intent());
  assert.equal(pool.status().waiting, 1);
  await first.close();
  const second = await waiting;
  assert.equal(runtimes.length, 2);
  assert.equal(pool.status().activeSessions, 1);
  await second.close();
});

test('a step timeout kills the fork and ends the session', async () => {
  const { pool, runtimes } = setup();
  const session = await pool.openSession(intent());
  runtimes[0]!.hangStep = 1;

  await assert.rejects(session.runStep(1), isCode('SIMULATION_TIMEOUT'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runtimes[0]?.closed, true);
  assert.equal(pool.status().activeSessions, 0);
  await assert.rejects(session.runStep(2), isCode('SESSION_INVALID'));
});

test('a session that is never closed expires and frees its slot', async () => {
  const { pool, runtimes } = setup({ maxSessions: 1, sessionTimeoutMs: 20 });
  const session = await pool.openSession(intent());
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.equal(runtimes[0]?.closed, true);
  await assert.rejects(session.runStep(1), isCode('SIMULATION_TIMEOUT'));
  const next = await pool.openSession(intent());
  await next.close();
});

test('a session that does not open in time has its fork killed', async () => {
  const { pool, runtimes, setOnStart } = setup();
  setOnStart((runtime) => {
    runtime.hangOpen = true;
  });
  await assert.rejects(pool.openSession(intent()), isCode('SIMULATION_TIMEOUT'));
  assert.equal(runtimes[0]?.closed, true);
  assert.equal(pool.status().activeSessions, 0);
  assert.deepEqual(pool.pids(), []);
});

test('repeated start failures make openSession fail fast', async () => {
  const { pool, runtimes, events } = setup({}, 5);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    await assert.rejects(pool.openSession(intent()), isCode('FORK_START_FAILED'));
  }
  await assert.rejects(
    pool.openSession(intent()),
    (error: unknown) => isCode('FORK_START_FAILED')(error) && (error as SimulatorError).retryable,
  );
  assert.equal(runtimes.length, 0);
  assert.ok(events.some((event) => event.type === 'start_failures_limit_reached'));
  assert.equal(pool.status().activeSessions, 0);
  assert.equal(pool.status().recentStartFailures, 2);
});

test('start failures expire with the window', async () => {
  let clock = 1_000;
  const { pool } = setup({ now: () => clock, startFailureWindowMs: 100 }, 2);
  await assert.rejects(pool.openSession(intent()), isCode('FORK_START_FAILED'));
  await assert.rejects(pool.openSession(intent()), isCode('FORK_START_FAILED'));
  clock += 200;
  const session = await pool.openSession(intent());
  await session.close();
});

test('close kills every fork and fails waiting and later requests', async () => {
  const { pool, runtimes } = setup({ maxSessions: 1, acquireTimeoutMs: 5_000 });
  const session = await pool.openSession(intent());
  const waiting = pool.openSession(intent());

  await pool.close();
  await assert.rejects(waiting, isCode('SIMULATION_ABORTED'));
  assert.equal(runtimes[0]?.closed, true);
  await assert.rejects(session.runStep(1), isCode('SIMULATION_ABORTED'));
  await assert.rejects(pool.openSession(intent()), isCode('SIMULATION_ABORTED'));
  assert.equal(pool.status().closed, true);
});

test('rejects invalid pool options', () => {
  assert.throws(
    () => setup({ maxSessions: 0 }),
    isCode('FORK_CONFIGURATION_INVALID'),
  );
});
