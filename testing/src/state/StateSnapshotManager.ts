import { randomUUID } from "node:crypto";

import type {
  StateCaptureContext
} from "./StateProvider.js";

import type {
  ObservedState,
  StateObserver
} from "./StateObserver.js";

import type {
  StateSnapshot
} from "../models/StateSnapshot.js";

export interface StateSnapshotPersistence {
  saveSnapshot(snapshot: StateSnapshot): Promise<void>;
}

export interface StateSnapshotManagerOptions {
  stateObserver: StateObserver;
  persistence: StateSnapshotPersistence;
}


export class StateSnapshotManager {
  private readonly stateObserver: StateObserver;

  private readonly persistence: StateSnapshotPersistence;

  constructor(options: StateSnapshotManagerOptions) {
    this.stateObserver = options.stateObserver;
    this.persistence = options.persistence;
  }


    async captureAndSave(
    context: StateCaptureContext
  ): Promise<StateSnapshot> {
    const observedState = await this.stateObserver.observe(context);

    const snapshot = this.createSnapshot(
      context,
      observedState
    );

    await this.persistence.saveSnapshot(snapshot);

    return snapshot;
  }

      private createSnapshot(
    context: StateCaptureContext,
    observedState: ObservedState
  ): StateSnapshot {
    return {
      id: randomUUID(),
      testRunId: context.testRunId,
      repetitionId: context.repetitionId,
      instanceId: context.instance.id,
      type: context.snapshotType,
      capturedAt: new Date().toISOString(),

      ...(observedState.blockchainState !== undefined && {
        blockchainState: observedState.blockchainState
      }),

      ...(observedState.applicationState !== undefined && {
        applicationState: observedState.applicationState
      }),

      captureStatus: observedState.captureStatus,
      captureErrors: observedState.captureErrors
    };
  }
}