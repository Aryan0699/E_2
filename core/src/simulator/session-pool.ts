import type { ExecutionIntent } from '../domain/execution-intent.js';
import type { SimulationReport } from '../domain/simulation-report.js';
import { parseIntentForSimulation } from './request-adapter.js';
import { SimulatorError } from './simulator.errors.js';
import type { SessionSimulator, SimulationForkInfo, SimulationSession } from './simulator.types.js';

/** A session running on one private fork (implemented by EoaSimulationSession). */
export interface ForkSession {
  readonly stepCount: number;
  readonly sessionId?: string;
  runStep(stepIndex: number, rollbackFailure?: boolean, retain?: (report: SimulationReport) => boolean): Promise<SimulationReport>;
  rewindTo?(prefixLength: number, nextIntent: ExecutionIntent): Promise<SimulationReport | void>;
  markClosed?(): void;
}

/** One freshly started fork that serves exactly one session and is then destroyed. */
export interface SessionForkRuntime {
  readonly pid: number | undefined;
  /** Local loopback port of this fork (never the upstream URL). */
  readonly port: number;
  openSession(intent: ExecutionIntent): Promise<ForkSession>;
  close(): Promise<void>;
}

export type SessionPoolEvent =
  | { readonly type: 'session_opened'; readonly pid: number | undefined; readonly port: number }
  | { readonly type: 'session_closed'; readonly reason: 'closed' | 'step_timeout' | 'session_timeout' | 'shutdown' }
  | { readonly type: 'start_failed'; readonly code: string }
  | { readonly type: 'start_failures_limit_reached' }
  | { readonly type: 'busy' };

export interface SessionPoolOptions {
  /** Most forks alive at once (open sessions plus forks starting). */
  readonly maxSessions: number;
  /** How long openSession waits for a free slot before failing with SIMULATOR_BUSY. */
  readonly acquireTimeoutMs: number;
  /** Limit for opening a session and for each runStep. On timeout the fork is destroyed. */
  readonly stepTimeoutMs: number;
  /** Total lifetime of a session. On expiry the fork is destroyed even if the caller never closes it. */
  readonly sessionTimeoutMs: number;
  /** Fork start failures allowed within startFailureWindowMs before openSession fails fast. */
  readonly maxStartFailures: number;
  readonly startFailureWindowMs: number;
  readonly now?: () => number;
  readonly onEvent?: (event: SessionPoolEvent) => void;
}

export interface SessionPoolStatus {
  readonly activeSessions: number;
  readonly waiting: number;
  readonly recentStartFailures: number;
  readonly closed: boolean;
}

interface Waiter {
  readonly resolve: () => void;
  readonly reject: (error: SimulatorError) => void;
  readonly timer: NodeJS.Timeout;
}

type CloseReason = 'closed' | 'step_timeout' | 'session_timeout' | 'shutdown';

/**
 * Gives every request its own Anvil fork, forked at the moment the request starts.
 *
 * - Requests never share chain state, never queue behind each other's simulations, and always see a fresh fork.
 * - At most `maxSessions` forks live at once; extra requests wait up to `acquireTimeoutMs`, then fail closed with
 *   SIMULATOR_BUSY (retryable). There is no fallback to a shared fork.
 * - A step that times out, or a session that outlives `sessionTimeoutMs`, has its fork killed, so an abandoned run
 *   cannot keep using resources.
 * - The pool knows the PID of every live fork (`pids()`), so the host can kill them when the process exits.
 */
export class ForkSessionPool implements SessionSimulator {
  readonly #startRuntime: () => Promise<SessionForkRuntime>;
  readonly #options: SessionPoolOptions;
  readonly #now: () => number;
  readonly #active = new Set<PooledSession>();
  readonly #pids = new Set<number>();
  readonly #waiters: Waiter[] = [];
  #slotsInUse = 0;
  #startFailures: number[] = [];
  #closed = false;

  constructor(startRuntime: () => Promise<SessionForkRuntime>, options: SessionPoolOptions) {
    for (const [name, value] of Object.entries({
      maxSessions: options.maxSessions,
      acquireTimeoutMs: options.acquireTimeoutMs,
      stepTimeoutMs: options.stepTimeoutMs,
      sessionTimeoutMs: options.sessionTimeoutMs,
      startFailureWindowMs: options.startFailureWindowMs,
    })) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new SimulatorError(
          'FORK_CONFIGURATION_INVALID',
          'fork',
          `The session pool option ${name} must be a positive integer.`,
        );
      }
    }
    this.#startRuntime = startRuntime;
    this.#options = options;
    this.#now = options.now ?? (() => Date.now());
  }

  status(): SessionPoolStatus {
    return {
      activeSessions: this.#active.size,
      waiting: this.#waiters.length,
      recentStartFailures: this.#recentStartFailures().length,
      closed: this.#closed,
    };
  }

  /** PIDs of every live fork. Safe to expose: local process ids only. */
  pids(): number[] {
    return [...this.#pids];
  }

  async openSession(value: ExecutionIntent): Promise<SimulationSession> {
    this.#assertOpen();
    // Reject malformed input before starting any process.
    const intent = parseIntentForSimulation(value);
    if (intent.account.type !== 'eoa') {
      throw new SimulatorError('INVALID_INTENT', 'validation', 'Smart-account simulation is not available yet.');
    }
    if (this.#recentStartFailures().length >= this.#options.maxStartFailures) {
      this.#options.onEvent?.({ type: 'start_failures_limit_reached' });
      throw new SimulatorError(
        'FORK_START_FAILED',
        'fork',
        'Simulation forks keep failing to start; new sessions are paused for now.',
        { retryable: true },
      );
    }

    await this.#acquireSlot();
    let runtime: SessionForkRuntime;
    try {
      runtime = await this.#startRuntime();
    } catch (cause) {
      this.#releaseSlot();
      this.#startFailures = [...this.#recentStartFailures(), this.#now()];
      const error = cause instanceof SimulatorError
        ? cause
        : new SimulatorError('FORK_START_FAILED', 'fork', 'The simulation fork could not be started.', { cause });
      this.#options.onEvent?.({ type: 'start_failed', code: error.code });
      throw error;
    }
    if (runtime.pid !== undefined) this.#pids.add(runtime.pid);

    const destroyRuntime = async () => {
      await runtime.close().catch(() => undefined);
      if (runtime.pid !== undefined) this.#pids.delete(runtime.pid);
    };

    try {
      this.#assertOpen();
      const inner = await withTimeout(
        runtime.openSession(intent),
        this.#options.stepTimeoutMs,
        () => new SimulatorError('SIMULATION_TIMEOUT', 'fork', 'The simulation session did not open in time.'),
      );
      this.#assertOpen();
      const session = new PooledSession(inner, {
        fork: Object.freeze({ pid: runtime.pid, port: runtime.port }),
        stepTimeoutMs: this.#options.stepTimeoutMs,
        sessionTimeoutMs: this.#options.sessionTimeoutMs,
        destroy: async (pooled, reason) => {
          this.#active.delete(pooled);
          await destroyRuntime();
          this.#releaseSlot();
          this.#options.onEvent?.({ type: 'session_closed', reason });
        },
      });
      this.#active.add(session);
      this.#options.onEvent?.({ type: 'session_opened', pid: runtime.pid, port: runtime.port });
      return session;
    } catch (error) {
      await destroyRuntime();
      this.#releaseSlot();
      throw error;
    }
  }

  /** Destroys every live fork and fails every waiting request. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(aborted());
    }
    await Promise.all([...this.#active].map((session) => session.destroy('shutdown')));
  }

  #assertOpen(): void {
    if (this.#closed) throw aborted();
  }

  #acquireSlot(): Promise<void> {
    if (this.#slotsInUse < this.#options.maxSessions) {
      this.#slotsInUse += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        // #releaseSlot hands its slot straight to the waiter, so the count is unchanged here.
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.#waiters.indexOf(waiter);
          if (index >= 0) this.#waiters.splice(index, 1);
          this.#options.onEvent?.({ type: 'busy' });
          reject(new SimulatorError(
            'SIMULATOR_BUSY',
            'fork',
            'All simulation forks are in use; try again shortly.',
          ));
        }, this.#options.acquireTimeoutMs),
      };
      this.#waiters.push(waiter);
    });
  }

  #releaseSlot(): void {
    const next = this.#waiters.shift();
    if (next) {
      clearTimeout(next.timer);
      next.resolve();
      return;
    }
    this.#slotsInUse = Math.max(0, this.#slotsInUse - 1);
  }

  #recentStartFailures(): number[] {
    const cutoff = this.#now() - this.#options.startFailureWindowMs;
    return this.#startFailures.filter((time) => time > cutoff);
  }
}

interface PooledSessionOptions {
  readonly fork: SimulationForkInfo;
  readonly stepTimeoutMs: number;
  readonly sessionTimeoutMs: number;
  readonly destroy: (session: PooledSession, reason: CloseReason) => Promise<void>;
}

class PooledSession implements SimulationSession {
  readonly #inner: ForkSession;
  readonly #options: PooledSessionOptions;
  readonly #lifetime: NodeJS.Timeout;
  readonly #ended: Promise<never>;
  readonly rewindTo?: (prefixLength: number, nextIntent: ExecutionIntent) => Promise<SimulationReport | void>;
  #endWith: (error: SimulatorError) => void = () => undefined;
  #destroyed: Promise<void> | undefined;
  #reason: CloseReason | undefined;

  constructor(inner: ForkSession, options: PooledSessionOptions) {
    this.#inner = inner;
    this.#options = options;
    this.#ended = new Promise<never>((_resolve, reject) => {
      this.#endWith = reject;
    });
    this.#ended.catch(() => undefined);
    this.#lifetime = setTimeout(() => {
      void this.destroy('session_timeout');
    }, options.sessionTimeoutMs);
    this.#lifetime.unref();
    if (inner.rewindTo) {
      this.rewindTo = (prefixLength, nextIntent) => this.#rewindTo(prefixLength, nextIntent);
    }
  }

  get stepCount(): number {
    return this.#inner.stepCount;
  }

  get sessionId(): string | undefined {
    return this.#inner.sessionId;
  }

  get fork(): SimulationForkInfo {
    return this.#options.fork;
  }

  async runStep(stepIndex: number, rollbackFailure?: boolean, retain?: (report: SimulationReport) => boolean): Promise<SimulationReport> {
    if (this.#destroyed) throw this.#endedError(this.#reason);
    const step = this.#inner.runStep(stepIndex, rollbackFailure, retain);
    try {
      return await withTimeout(
        Promise.race([step, this.#ended]),
        this.#options.stepTimeoutMs,
        () => new SimulatorError('SIMULATION_TIMEOUT', 'execution', 'The simulation step did not finish in time.'),
        () => void this.destroy('step_timeout'),
      );
    } catch (error) {
      // A run that fails because its fork was destroyed underneath it reports why the fork went away.
      if (this.#destroyed && !(error instanceof SimulatorError && error.code === 'SIMULATION_TIMEOUT')) {
        throw this.#endedError(this.#reason);
      }
      throw error;
    } finally {
      step.catch(() => undefined);
    }
  }

  async #rewindTo(prefixLength: number, nextIntent: ExecutionIntent): Promise<SimulationReport | void> {
    if (this.#destroyed) throw this.#endedError(this.#reason);
    if (!this.#inner.rewindTo) {
      throw new SimulatorError('SESSION_INVALID', 'validation', 'Session rewind is not supported.');
    }
    const op = this.#inner.rewindTo(prefixLength, nextIntent);
    try {
      return await withTimeout(
        Promise.race([op, this.#ended]),
        this.#options.stepTimeoutMs,
        () => new SimulatorError('SIMULATION_TIMEOUT', 'execution', 'The simulation rewind did not finish in time.'),
        () => void this.destroy('step_timeout'),
      );
    } catch (error) {
      if (this.#destroyed && !(error instanceof SimulatorError && error.code === 'SIMULATION_TIMEOUT')) {
        throw this.#endedError(this.#reason);
      }
      await this.destroy('closed').catch(() => undefined);
      throw error;
    } finally {
      op.catch(() => undefined);
    }
  }

  close(): Promise<void> {
    return this.destroy('closed');
  }

  destroy(reason: CloseReason): Promise<void> {
    this.#destroyed ??= (async () => {
      this.#reason = reason;
      clearTimeout(this.#lifetime);
      this.#inner.markClosed?.();
      this.#endWith(this.#endedError(reason));
      await this.#options.destroy(this, reason);
    })();
    return this.#destroyed;
  }

  #endedError(reason: CloseReason | undefined): SimulatorError {
    if (reason === 'session_timeout') {
      return new SimulatorError('SIMULATION_TIMEOUT', 'execution', 'The simulation session expired.');
    }
    if (reason === 'shutdown') return aborted();
    return new SimulatorError('SESSION_INVALID', 'validation', 'The simulation session is closed.');
  }
}

function aborted(): SimulatorError {
  return new SimulatorError('SIMULATION_ABORTED', 'fork', 'The transaction simulator has been shut down.');
}

function withTimeout<T>(
  operation: Promise<T>,
  timeoutMs: number,
  timeoutError: () => SimulatorError,
  onTimeout?: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout?.();
      reject(timeoutError());
    }, timeoutMs);
    operation.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}
