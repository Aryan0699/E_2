import type { ExecutionIntent } from '../domain/execution-intent.js';
import type { SimulationReport } from '../domain/simulation-report.js';

/**
 * Factual simulation boundary used by the orchestrator.
 * Implementations may fork a chain internally, but callers depend only on this contract.
 */
export interface Simulator {
  simulate(intent: ExecutionIntent): Promise<SimulationReport>;
}
