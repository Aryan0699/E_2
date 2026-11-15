import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  AnvilSnapshotIsolation,
  SimulatorError,
  parseSnapshotId,
  type AnvilSnapshotClient,
} from '../../../src/simulator/index.js';

class FakeSnapshotClient implements AnvilSnapshotClient {
  blockNumber = 100n;
  snapshotValue: unknown = '0x1';
  revertResult: boolean | void = true;
  snapshotError: unknown;
  revertError: unknown;
  restoreBlock = 100n;
  readonly calls: string[] = [];

  async getBlockNumber(): Promise<bigint> {
    this.calls.push('block');
    return this.blockNumber;
  }

  async snapshot(): Promise<unknown> {
    this.calls.push('snapshot');
    if (this.snapshotError) throw this.snapshotError;
    return this.snapshotValue;
  }

  async revert(): Promise<boolean | void> {
    this.calls.push('revert');
    if (this.revertError) throw this.revertError;
    this.blockNumber = this.restoreBlock;
    return this.revertResult;
  }
}

test('runs an operation inside a snapshot and verifies restoration', async () => {
  const client = new FakeSnapshotClient();
  const isolation = new AnvilSnapshotIsolation(client);

  const result = await isolation.run(async () => {
    client.calls.push('operation');
    client.blockNumber = 101n;
    return 'simulation-result';
  });

  assert.equal(result, 'simulation-result');
  assert.equal(isolation.usable, true);
  assert.deepEqual(client.calls, ['block', 'snapshot', 'operation', 'revert', 'block']);
});

test('always restores state before rethrowing an operation failure', async () => {
  const client = new FakeSnapshotClient();
  const isolation = new AnvilSnapshotIsolation(client);
  const operationError = new Error('execution failed');

  await assert.rejects(
    isolation.run(async () => {
      client.blockNumber = 101n;
      throw operationError;
    }),
    (error: unknown) => error === operationError,
  );

  assert.equal(client.blockNumber, 100n);
  assert.equal(isolation.usable, true);
  assert.equal(client.calls.includes('revert'), true);
});

test('serializes operations so snapshots cannot interleave', async () => {
  const client = new FakeSnapshotClient();
  const isolation = new AnvilSnapshotIsolation(client);
  const order: string[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  const first = isolation.run(async () => {
    order.push('first:start');
    await firstGate;
    order.push('first:end');
  });
  const second = isolation.run(async () => {
    order.push('second:start');
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['first:start']);
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['first:start', 'first:end', 'second:start']);
});

test('rejects invalid snapshot identifiers before running the operation', async () => {
  for (const value of [undefined, '', '1', '0x', '0x01', '0xzz']) {
    assert.throws(
      () => parseSnapshotId(value),
      (error: unknown) => error instanceof SimulatorError
        && error.code === 'SNAPSHOT_FAILED'
        && error.stage === 'snapshot',
    );
  }

  const client = new FakeSnapshotClient();
  client.snapshotValue = 'malicious snapshot output';
  const isolation = new AnvilSnapshotIsolation(client);
  let operationCalled = false;

  await assert.rejects(
    isolation.run(async () => {
      operationCalled = true;
    }),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'SNAPSHOT_FAILED'
      && !JSON.stringify(error.toPayload()).includes('malicious'),
  );
  assert.equal(operationCalled, false);
  assert.equal(client.calls.includes('revert'), false);
});

test('sanitizes snapshot RPC failures', async () => {
  const client = new FakeSnapshotClient();
  client.snapshotError = new Error('private RPC response');

  await assert.rejects(
    new AnvilSnapshotIsolation(client).run(async () => undefined),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'SNAPSHOT_FAILED'
      && !JSON.stringify(error.toPayload()).match(/private|response/i),
  );
});

test('marks the fork unusable when revert fails and refuses later work', async () => {
  const client = new FakeSnapshotClient();
  client.revertResult = false;
  const isolation = new AnvilSnapshotIsolation(client);

  await assert.rejects(
    isolation.run(async () => 'result'),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'RESTORE_FAILED'
      && error.stage === 'restore',
  );
  assert.equal(isolation.usable, false);

  const callsAfterFailure = client.calls.length;
  await assert.rejects(
    isolation.run(async () => undefined),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'RESTORE_FAILED',
  );
  assert.equal(client.calls.length, callsAfterFailure);
});

test('fails restoration when Anvil returns a different block', async () => {
  const client = new FakeSnapshotClient();
  client.restoreBlock = 99n;
  const isolation = new AnvilSnapshotIsolation(client);

  await assert.rejects(
    isolation.run(async () => undefined),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'RESTORE_FAILED',
  );
  assert.equal(isolation.usable, false);
});

test('marks the fork unusable when post-revert state verification fails', async () => {
  const client = new FakeSnapshotClient();
  const isolation = new AnvilSnapshotIsolation(client);

  await assert.rejects(
    isolation.run(async () => undefined, async () => false),
    (error: unknown) => error instanceof SimulatorError
      && error.code === 'RESTORE_FAILED',
  );
  assert.equal(isolation.usable, false);
});

test('restoration failure takes precedence when execution also fails', async () => {
  const client = new FakeSnapshotClient();
  client.revertError = new Error('private restore failure');
  const isolation = new AnvilSnapshotIsolation(client);

  await assert.rejects(
    isolation.run(async () => {
      throw new Error('untrusted execution failure');
    }),
    (error: unknown) => {
      if (!(error instanceof SimulatorError)) return false;
      assert.equal(error.code, 'RESTORE_FAILED');
      assert.equal(error.cause instanceof AggregateError, true);
      assert.doesNotMatch(JSON.stringify(error.toPayload()), /private|untrusted/i);
      return true;
    },
  );
});
