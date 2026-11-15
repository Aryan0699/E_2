import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { ChildProcess } from 'node:child_process';

import {
  AnvilForkProcess,
  SimulatorError,
  type AnvilSpawn,
} from '../../../src/simulator/index.js';

class FakeChild extends EventEmitter {
  readonly pid = 4242;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly signals: NodeJS.Signals[] = [];
  exitOnSignal = true;

  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    this.signals.push(signal);
    if (this.exitOnSignal || signal === 'SIGKILL') {
      this.signalCode = signal;
      queueMicrotask(() => this.emit('exit', null, signal));
    }
    return true;
  }

  asChildProcess(): ChildProcess {
    return this as unknown as ChildProcess;
  }
}

const baseOptions = {
  anvilBin: 'anvil',
  forkUrl: 'https://rpc.example/v1/private-key',
  chainId: 11155111,
  startupTimeoutMs: 25,
  shutdownTimeoutMs: 5,
  pollIntervalMs: 1,
} as const;

test('starts a pinned local Anvil fork after the readiness probe succeeds', async () => {
  const child = new FakeChild();
  let spawnedArgs: readonly string[] = [];
  const spawn: AnvilSpawn = (_command, args) => {
    spawnedArgs = args;
    return child.asChildProcess();
  };
  let probes = 0;
  const fork = new AnvilForkProcess(
    { ...baseOptions, forkBlockNumber: 12_101_000n },
    {
      spawn,
      async probe(rpcUrl, chainId) {
        probes += 1;
        assert.equal(rpcUrl, 'http://127.0.0.1:8545');
        assert.equal(chainId, 11155111);
        if (probes === 1) throw new Error('not ready');
      },
    },
  );

  const info = await fork.start();

  assert.equal(fork.state, 'ready');
  assert.deepEqual(info, {
    rpcUrl: 'http://127.0.0.1:8545',
    chainId: 11155111,
    pid: 4242,
  });
  assert.deepEqual(spawnedArgs, [
    '--host', '127.0.0.1',
    '--port', '8545',
    '--chain-id', '11155111',
    '--fork-url', 'https://rpc.example/v1/private-key',
    '--fork-block-number', '12101000',
  ]);

  await fork.stop();
  assert.equal(fork.state, 'stopped');
  assert.deepEqual(child.signals, ['SIGTERM']);
});

test('rejects unsafe or invalid fork configuration without exposing secrets', () => {
  for (const options of [
    { ...baseOptions, forkUrl: 'file:///tmp/private-key' },
    { ...baseOptions, host: '0.0.0.0' as never },
    { ...baseOptions, chainId: 0 },
    { ...baseOptions, port: 65_536 },
    { ...baseOptions, startupTimeoutMs: 0 },
    { ...baseOptions, forkBlockNumber: -1n },
  ]) {
    assert.throws(
      () => new AnvilForkProcess(options),
      (error: unknown) => error instanceof SimulatorError
        && error.code === 'FORK_CONFIGURATION_INVALID'
        && !error.toPayload().message.includes('private-key'),
    );
  }
});

test('times out startup, sanitizes the failure and terminates the child', async () => {
  const child = new FakeChild();
  const fork = new AnvilForkProcess(baseOptions, {
    spawn: () => child.asChildProcess(),
    async probe() {
      throw new Error('provider leaked private-key');
    },
  });

  await assert.rejects(
    fork.start(),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'FORK_START_FAILED'
      && error.stage === 'fork'
      && error.retryable
      && !JSON.stringify(error.toPayload()).includes('private-key'),
  );
  assert.equal(fork.state, 'crashed');
  assert.deepEqual(child.signals, ['SIGTERM']);
});

test('reports a process exit before readiness as a safe startup failure', async () => {
  const child = new FakeChild();
  const fork = new AnvilForkProcess(baseOptions, {
    spawn: () => {
      queueMicrotask(() => {
        child.exitCode = 1;
        child.emit('exit', 1, null);
      });
      return child.asChildProcess();
    },
    probe: () => new Promise(() => undefined),
  });

  await assert.rejects(
    fork.start(),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'FORK_START_FAILED'
      && error.message === 'The Anvil fork exited before becoming ready.',
  );
  assert.equal(fork.state, 'crashed');
});

test('applies the startup timeout even when the readiness probe never settles', async () => {
  const child = new FakeChild();
  const fork = new AnvilForkProcess(baseOptions, {
    spawn: () => child.asChildProcess(),
    probe: () => new Promise(() => undefined),
  });

  await assert.rejects(
    fork.start(),
    (error: unknown) => error instanceof SimulatorError
      && error.message === 'The Anvil fork did not become ready before the startup timeout.',
  );
  assert.deepEqual(child.signals, ['SIGTERM']);
});

test('moves to crashed when Anvil exits unexpectedly after readiness', async () => {
  const child = new FakeChild();
  const fork = new AnvilForkProcess(baseOptions, {
    spawn: () => child.asChildProcess(),
    async probe() {},
  });

  await fork.start();
  child.exitCode = 2;
  child.emit('exit', 2, null);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(fork.state, 'crashed');
});

test('escalates shutdown to SIGKILL when the process ignores SIGTERM', async () => {
  const child = new FakeChild();
  child.exitOnSignal = false;
  const fork = new AnvilForkProcess(baseOptions, {
    spawn: () => child.asChildProcess(),
    async probe() {},
  });

  await fork.start();
  await fork.stop();

  assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(fork.state, 'stopped');
});
