import type { ExecutionTicket } from '../domain/execution-ticket.js';
import { setTimeout as sleep } from 'node:timers/promises';

import { getLogger, type Logger } from '../logger/logger.js';
import type { VerifyStepResult } from './execution.service.js';
import type { ExecutionTicketStore } from './execution.types.js';

/** Default pause before re-checking a waiting step: 1s, doubling, capped at 30s. */
export function defaultRetryDelayMs(attempt: number): number {
  return Math.min(30_000, 1_000 * 2 ** (Math.max(1, attempt) - 1));
}

export interface StepRef {
  readonly ticketId: string;
  readonly stepIndex: number;
}

export interface StepWatcherDependencies {
  readonly service: { verifyStep(ref: StepRef): Promise<VerifyStepResult> };
  readonly store: Pick<ExecutionTicketStore, 'listPendingSteps'>;
  readonly onSettled?: (ticket: ExecutionTicket) => Promise<void> | void;
  /** Pause before checking a still-waiting step again (attempt starts at 1). Default: 1s doubling to 30s. */
  readonly retryDelayMs?: (attempt: number) => number;
  /** Defaults to the shared logger; `null` disables logging. Ids, steps and codes only. */
  readonly logger?: Logger | null;
}

/**
 * Checks submitted steps on chain in the background, so no user request waits for a block.
 *
 * One loop per waiting step, never two for the same step. Each check waits for the receipt for a bounded time (the
 * verifier's receipt timeout); while the transaction is not mined, or the chain cannot be asked, it pauses and
 * checks again. A loop ends as soon as the step is settled, released or no longer waiting. On start it resumes every
 * step still waiting in the database, so a restart loses nothing.
 *
 * Load: the viem verifier's receipt waits share one block poller per chain client, so N waiting steps on a chain
 * cost one block subscription plus one receipt lookup per step per block, not N pollers.
 */
export class StepWatcher {
  readonly #deps: StepWatcherDependencies;
  readonly #log: Logger | undefined;
  readonly #delay: (attempt: number) => number;
  readonly #loops = new Map<string, Promise<void>>();
  #abort = new AbortController();
  #running = false;

  constructor(dependencies: StepWatcherDependencies) {
    this.#deps = dependencies;
    this.#delay = dependencies.retryDelayMs ?? defaultRetryDelayMs;
    const logger = dependencies.logger === undefined ? getLogger() : dependencies.logger;
    this.#log = logger?.child({ module: 'execution.watcher' });
  }

  /** Starts watching, resuming every step still waiting in the store. */
  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#abort = new AbortController();
    const pending = this.#deps.store.listPendingSteps();
    this.#log?.info({ resumed: pending.length }, 'step watcher started');
    for (const step of pending) this.track({ ticketId: step.ticketId, stepIndex: step.stepIndex });
  }

  /** Watches one step until it is settled. Ignored when already watched or when the watcher is stopped. */
  track(ref: StepRef): void {
    if (!this.#running) return;
    const key = `${ref.ticketId}#${ref.stepIndex}`;
    if (this.#loops.has(key)) return;
    const loop = this.#watch(ref).finally(() => this.#loops.delete(key));
    this.#loops.set(key, loop);
  }

  /** Steps being watched right now. */
  get watching(): number {
    return this.#loops.size;
  }

  /** Stops every loop and waits for in-flight checks to finish. Steps stay `submitted` and resume on next start. */
  async stop(): Promise<void> {
    if (!this.#running) return;
    this.#running = false;
    this.#abort.abort();
    await Promise.allSettled([...this.#loops.values()]);
    this.#log?.info({}, 'step watcher stopped');
  }

  /** Resolves when nothing is being watched (for tests and graceful shutdown). */
  async idle(): Promise<void> {
    while (this.#loops.size > 0) await Promise.allSettled([...this.#loops.values()]);
  }

  async #watch(ref: StepRef): Promise<void> {
    const signal = this.#abort.signal;
    for (let attempt = 1; !signal.aborted; attempt += 1) {
      let result: VerifyStepResult;
      try {
        result = await this.#deps.service.verifyStep(ref);
      } catch {
        result = { outcome: 'waiting', code: 'verifier_unavailable' };
      }
      if (result.outcome === 'settled' && this.#deps.onSettled) {
        try {
          await this.#deps.onSettled(result.ticket);
        } catch (error) {
          this.#log?.error({ ...ref, err: error }, 'post-confirmation preparation failed');
        }
      }
      if (result.outcome !== 'waiting') {
        this.#log?.debug({ ...ref, outcome: result.outcome, attempts: attempt }, 'step watch finished');
        return;
      }
      this.#log?.debug({ ...ref, code: result.code, attempt }, 'step still waiting');
      try {
        await sleep(this.#delay(attempt), undefined, { signal });
      } catch {
        return; // stopped
      }
    }
  }
}

export function createStepWatcher(dependencies: StepWatcherDependencies): StepWatcher {
  return new StepWatcher(dependencies);
}
