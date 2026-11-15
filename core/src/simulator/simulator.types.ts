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
 * `intentHash` = hash of steps[0..N], balances from before step 1 to after step N, and one entry per step 1..N.
 */
export interface SimulationSession {
  /** Number of steps in the intent the session was opened with. */
  readonly stepCount: number;
  /** Local process facts about this session's fork, for tracing. Never the upstream URL. */
  readonly fork?: SimulationForkInfo;
  /** Must be called with 1, 2, 3, ... in order. Fails with SESSION_INVALID after a failed step or out of order. */
  runStep(stepIndex: number): Promise<SimulationReport>;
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
