import { SimulatorError } from './simulator.errors.js';

export type AnvilSnapshotId = `0x${string}`;

export interface AnvilSnapshotClient {
  snapshot(): Promise<unknown>;
  revert(args: { readonly id: AnvilSnapshotId }): Promise<boolean | void>;
  getBlockNumber(): Promise<bigint>;
}

/**
 * Serializes work on one Anvil instance and guarantees that each operation is
 * reverted to its starting block before the next operation can begin.
 */
export class AnvilSnapshotIsolation {
  readonly #client: AnvilSnapshotClient;
  #queue: Promise<void> = Promise.resolve();
  #usable = true;

  constructor(client: AnvilSnapshotClient) {
    this.#client = client;
  }

  get usable(): boolean {
    return this.#usable;
  }

  run<T>(
    operation: () => Promise<T>,
    verifyRestored?: () => Promise<boolean>,
  ): Promise<T> {
    const run = this.#queue.then(() => this.#runNow(operation, verifyRestored));
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #runNow<T>(
    operation: () => Promise<T>,
    verifyRestored?: () => Promise<boolean>,
  ): Promise<T> {
    if (!this.#usable) {
      throw new SimulatorError(
        'RESTORE_FAILED',
        'restore',
        'The Anvil fork is unusable because a previous restoration failed.',
      );
    }

    let startingBlock: bigint;
    let snapshotId: AnvilSnapshotId;
    try {
      startingBlock = await this.#client.getBlockNumber();
      snapshotId = parseSnapshotId(await this.#client.snapshot());
    } catch (cause) {
      if (cause instanceof SimulatorError && cause.code === 'SNAPSHOT_FAILED') throw cause;
      throw new SimulatorError(
        'SNAPSHOT_FAILED',
        'snapshot',
        'The simulator could not create an Anvil state snapshot.',
        { cause },
      );
    }

    let result: T | undefined;
    let operationFailed = false;
    let operationError: unknown;
    try {
      result = await operation();
    } catch (error) {
      operationFailed = true;
      operationError = error;
    }

    try {
      const reverted = await this.#client.revert({ id: snapshotId });
      if (reverted === false) throw new Error('Anvil rejected the snapshot ID.');
      const restoredBlock = await this.#client.getBlockNumber();
      if (restoredBlock !== startingBlock) {
        throw new Error('Anvil returned a different block after restoration.');
      }
      if (verifyRestored && !(await verifyRestored())) {
        throw new Error('The restored chain state does not match the pre-simulation state.');
      }
    } catch (restoreError) {
      this.#usable = false;
      throw new SimulatorError(
        'RESTORE_FAILED',
        'restore',
        'The simulator could not restore the Anvil fork state.',
        {
          cause: operationFailed
            ? new AggregateError([operationError, restoreError], 'Operation and restoration both failed.')
            : restoreError,
        },
      );
    }

    if (operationFailed) throw operationError;
    return result as T;
  }
}

export function parseSnapshotId(value: unknown): AnvilSnapshotId {
  if (typeof value !== 'string' || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value)) {
    throw new SimulatorError(
      'SNAPSHOT_FAILED',
      'snapshot',
      'Anvil returned an invalid snapshot identifier.',
    );
  }
  return value as AnvilSnapshotId;
}
