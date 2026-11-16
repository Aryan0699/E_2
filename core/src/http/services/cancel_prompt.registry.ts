import { randomUUID } from 'node:crypto';

/**
 * In-memory registry of running agent turns ("prompts"), so a user can stop one.
 * Each run owns an AbortController; stopping a run aborts its signal, and the agent
 * (LLM calls, MCP tool calls) winds down because it was handed that signal.
 *
 * In memory on purpose: an AbortController is a live object of this process. One
 * shared instance is created in server.ts and used by the HTTP routes, and later by
 * the chat handler that starts runs. It has no HTTP knowledge, so it is easy to test.
 *
 * Contract for whatever starts an agent turn (the future chat.send handler):
 *
 *   const { runId, signal } = runs.start(userId, chatSessionId);
 *   try {
 *     const result = await orchestrator.handle(chatSessionId, text, { signal });
 *     runs.finish(runId, result.status);          // 'completed' | 'failed' | 'cancelled'
 *   } catch {
 *     runs.finish(runId, signal.aborted ? 'cancelled' : 'failed');
 *   }
 *
 * Every started run must be finished, or it shows as active until the server restarts.
 */

export type RunStatus = 'running' | 'stopping' | 'completed' | 'failed' | 'cancelled';
export type FinalRunStatus = Extract<RunStatus, 'completed' | 'failed' | 'cancelled'>;

/** What the routes return for a run. Never includes the owner or the AbortController. */
export interface RunView {
  readonly runId: string;
  readonly sessionId: string;
  readonly status: RunStatus;
  /** Unix milliseconds. */
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly cancelReason: string | null;
}

export type StopResult =
  | { readonly kind: 'stopping'; readonly run: RunView }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'finished'; readonly finalStatus: FinalRunStatus }
  | { readonly kind: 'shutting_down' };

/** A second turn in a chat session that still has one running. */
export class RunAlreadyActiveError extends Error {
  constructor(readonly runId: string) {
    super('This chat already has a running prompt.');
    this.name = 'RunAlreadyActiveError';
  }
}

export interface RunRegistryOptions {
  /** How long a finished run stays queryable (status, and 409 on a late stop). Default 10 minutes. */
  readonly finishedRetentionMs?: number;
  /** How often finished runs past retention are removed. Default 1 minute. */
  readonly sweepIntervalMs?: number;
  /** Clock, for tests. */
  readonly now?: () => number;
}

/** Reason used when the user stops a run without giving one. */
export const DEFAULT_STOP_REASON = 'stopped by user';

interface RunEntry {
  readonly runId: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly controller: AbortController;
  readonly startedAt: number;
  status: RunStatus;
  finishedAt: number | null;
  cancelReason: string | null;
}

export class RunRegistry {
  readonly #runs = new Map<string, RunEntry>();
  readonly #retentionMs: number;
  readonly #now: () => number;
  readonly #sweepTimer: NodeJS.Timeout;
  #shuttingDown = false;

  constructor(options: RunRegistryOptions = {}) {
    this.#retentionMs = options.finishedRetentionMs ?? 10 * 60_000;
    this.#now = options.now ?? Date.now;
    this.#sweepTimer = setInterval(() => this.sweep(), options.sweepIntervalMs ?? 60_000);
    // The sweep alone must not keep the process alive.
    this.#sweepTimer.unref();
  }

  /**
   * Registers a new run and returns its id and the signal to hand to the agent.
   * Throws RunAlreadyActiveError if this chat session already has a live run, and
   * refuses new runs while the server is shutting down.
   */
  start(userId: string, sessionId: string, runId: string = randomUUID()): { runId: string; signal: AbortSignal } {
    if (this.#shuttingDown) throw new Error('The server is shutting down; no new runs.');
    for (const run of this.#runs.values()) {
      if (run.userId === userId && run.sessionId === sessionId && isActive(run.status)) {
        throw new RunAlreadyActiveError(run.runId);
      }
    }
    if (this.#runs.has(runId)) throw new Error(`Run id ${runId} is already registered.`);

    const controller = new AbortController();
    this.#runs.set(runId, {
      runId,
      userId,
      sessionId,
      controller,
      startedAt: this.#now(),
      status: 'running',
      finishedAt: null,
      cancelReason: null,
    });
    return { runId, signal: controller.signal };
  }

  /**
   * Asks a run to stop. Only its owner can; for anyone else the run does not exist.
   * Stopping a run that is already stopping succeeds again (double-clicking Stop is harmless).
   */
  stop(runId: string, userId: string, reason?: string): StopResult {
    const run = this.#owned(runId, userId);
    if (!run) return { kind: 'not_found' };
    if (!isActive(run.status)) return { kind: 'finished', finalStatus: run.status as FinalRunStatus };
    // During shutdown abortAll() is already stopping every run; say so instead of "stopping".
    if (this.#shuttingDown) return { kind: 'shutting_down' };
    if (run.status === 'stopping') return { kind: 'stopping', run: view(run) };

    run.status = 'stopping';
    run.cancelReason = reason ?? DEFAULT_STOP_REASON;
    // The reason travels with the signal: the MCP SDK sends it in notifications/cancelled.
    run.controller.abort(run.cancelReason);
    return { kind: 'stopping', run: view(run) };
  }

  /**
   * Records how a run ended. Called by whatever started it. A run that was being
   * stopped but finished normally anyway keeps the real outcome. Unknown or already
   * finished runs are ignored, so a late or double call is harmless.
   */
  finish(runId: string, status: FinalRunStatus): void {
    const run = this.#runs.get(runId);
    if (!run || !isActive(run.status)) return;
    run.status = status;
    run.finishedAt = this.#now();
  }

  /** One run's state, or undefined if it does not exist or is not this user's. */
  get(runId: string, userId: string): RunView | undefined {
    const run = this.#owned(runId, userId);
    return run ? view(run) : undefined;
  }

  /** This user's running or stopping runs, oldest first. */
  listActive(userId: string): RunView[] {
    return [...this.#runs.values()]
      .filter((run) => run.userId === userId && isActive(run.status))
      .sort((a, b) => a.startedAt - b.startedAt)
      .map(view);
  }

  /**
   * Server shutdown: refuse new runs and abort every live one. Each run still
   * reports its own end through finish(). Returns how many runs were aborted.
   */
  abortAll(reason = 'server shutting down'): number {
    this.#shuttingDown = true;
    let aborted = 0;
    for (const run of this.#runs.values()) {
      if (run.status !== 'running') continue;
      run.status = 'stopping';
      run.cancelReason = reason;
      run.controller.abort(reason);
      aborted += 1;
    }
    return aborted;
  }

  /** Removes finished runs older than the retention period. Runs on a timer; public for tests. */
  sweep(): void {
    const cutoff = this.#now() - this.#retentionMs;
    for (const [runId, run] of this.#runs) {
      if (run.finishedAt !== null && run.finishedAt <= cutoff) this.#runs.delete(runId);
    }
  }

  /** Stops the sweep timer. Call when the registry is no longer used (tests, shutdown). */
  close(): void {
    clearInterval(this.#sweepTimer);
  }

  #owned(runId: string, userId: string): RunEntry | undefined {
    const run = this.#runs.get(runId);
    return run && run.userId === userId ? run : undefined;
  }
}

function isActive(status: RunStatus): boolean {
  return status === 'running' || status === 'stopping';
}

function view(run: RunEntry): RunView {
  return {
    runId: run.runId,
    sessionId: run.sessionId,
    status: run.status,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    cancelReason: run.cancelReason,
  };
}
