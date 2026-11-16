import type { Logger } from '../logger/logger.js';
import { createInProcessExecutionEvents, type ExecutionEvents } from './execution-events.js';
import { ExecutionService } from './execution.service.js';
import type { ExecutionTicketStore, ExecutionVerifier } from './execution.types.js';
import { StepWatcher } from './step-watcher.js';

export interface ExecutionRuntime {
  readonly service: ExecutionService;
  readonly watcher: StepWatcher;
  readonly events: ExecutionEvents;
}

/**
 * Wires the execution side together: the service records what the user does, the watcher checks submitted steps on
 * chain in the background, and every ticket change is published on `events`. Call `watcher.start()` once the
 * database is open (it resumes steps left waiting by a previous run) and `watcher.stop()` on shutdown.
 */
export function createExecutionRuntime(dependencies: {
  readonly store: ExecutionTicketStore;
  readonly verifier: ExecutionVerifier;
  /** Defaults to in-process (one instance). */
  readonly events?: ExecutionEvents;
  readonly now?: () => number;
  readonly logger?: Logger | null;
  readonly retryDelayMs?: (attempt: number) => number;
}): ExecutionRuntime {
  const events = dependencies.events ?? createInProcessExecutionEvents();
  let watcher: StepWatcher | undefined;
  const service = new ExecutionService({
    store: dependencies.store,
    verifier: dependencies.verifier,
    events,
    ...(dependencies.now ? { now: dependencies.now } : {}),
    ...(dependencies.logger === undefined ? {} : { logger: dependencies.logger }),
    onStepSubmitted: (ref) => watcher?.track(ref),
  });
  watcher = new StepWatcher({
    service,
    store: dependencies.store,
    ...(dependencies.retryDelayMs ? { retryDelayMs: dependencies.retryDelayMs } : {}),
    ...(dependencies.logger === undefined ? {} : { logger: dependencies.logger }),
  });
  return { service, watcher, events };
}
