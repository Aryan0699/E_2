import type {
  ApplicationStateSnapshot,
  BlockchainStateSnapshot
} from "../models/StateSnapshot.js";
import type { InstanceContext } from "../models/InstanceContext.js";
import type { SnapshotType } from "../models/StateSnapshot.js";

export interface StateCaptureContext {
  instance: InstanceContext;
  testRunId: string;
  repetitionId: string;
  snapshotType: SnapshotType;
  signal?: AbortSignal;
}

export interface StateProvider<TState = unknown> {
  readonly source: string;

  capture(
    context: StateCaptureContext
  ): Promise<StateCaptureResult<TState>>;
}

export interface BlockchainStateProvider
  extends StateProvider<BlockchainStateSnapshot> {
  readonly source: "blockchain";
}

export interface ApplicationDatabaseStateProvider
  extends StateProvider<ApplicationStateSnapshot> {
  readonly source: "application-database";
}

export interface StateCaptureError {
  source: string;
  message: string;
}

export type StateCaptureResult<TState> =
  | {
      state: TState;
      status: "complete";
      errors: [];
    }
  | {
      state: TState;
      status: "partial";
      errors: [StateCaptureError, ...StateCaptureError[]];
    }
  | {
      status: "failed";
      errors: [StateCaptureError, ...StateCaptureError[]];
    };

export interface StateProviderRegistry {
  register(provider: StateProvider<unknown>): void;

  get(source: string): StateProvider<unknown> | undefined;

  getAll(): readonly StateProvider<unknown>[];

  has(source: string): boolean;

  unregister(source: string): boolean;
}
export interface StateProviderRegistryOptions {
  providers?: readonly StateProvider<unknown>[];
}