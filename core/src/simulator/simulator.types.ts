import type { ExecutionIntent } from '../domain/execution-intent.js';
import type { SimulationReport } from '../domain/simulation-report.js';

/**
 * Factual simulation boundary used by the orchestrator.
 * Implementations may fork a chain internally, but callers depend only on this contract.
 */
export interface Simulator {
  simulate(intent: ExecutionIntent): Promise<SimulationReport>;
}

/**
 * One request's private fork. Steps run one at a time on top of each other, so step N sees the state that steps
 * 1..N-1 left behind, without replaying them.
 *
 * `runStep(N)` returns the same report `simulate()` would return for the intent cut to its first N steps:
 * The report binds to the full session intent and includes the completed prefix.
 */
export interface SimulationSession {
  /** Number of steps in the intent the session was opened with. */
  readonly stepCount: number;
  readonly sessionId?: string | undefined;
  /** Local process facts about this session's fork, for tracing. Never the upstream URL. */
  readonly fork?: SimulationForkInfo;
  /** Runs each step once in order. With checkpoints enabled, failed or excluded steps are rolled back. */
  runStep(stepIndex: number, rollbackFailure?: boolean, retain?: (report: SimulationReport) => boolean): Promise<SimulationReport>;
  /** Restores the fork to `prefixLength` committed steps and rebinds the session to `nextIntent`. */
  rewindTo?(prefixLength: number, nextIntent: ExecutionIntent): Promise<SimulationReport | void>;
  /** Destroys the fork. Idempotent; always call it (in `finally`). */
  close(): Promise<void>;
}

export interface SimulationForkInfo {
  readonly pid: number | undefined;
  /** Loopback port of the fork. */
  readonly port: number;
}

export interface SessionSimulator {
  openSession(intent: ExecutionIntent): Promise<SimulationSession>;
}
