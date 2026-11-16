import { transaction } from '../db/index.js';
import type { ExecutionTicket } from '../domain/execution-ticket.js';
import type { HostContext, OrchestratorRun } from '../orchestrator/index.js';
import { createExecutionTicket } from '../repositories/execution-tickets/index.js';
import { saveOrchestratorRun } from '../repositories/orchestrator-runs/index.js';

export interface RecordPreparedRunInput {
  /** What Orchestrator.prepare() returned. */
  readonly run: OrchestratorRun;
  /** The intent as passed to prepare(). */
  readonly raw: unknown;
  /** The same trusted host context passed to prepare(). */
  readonly context: HostContext;
  /** Ticket lifetime (config: execution.ticketTtlMs). */
  readonly ttlMs: number;
  readonly now?: number;
}

/**
 * Stores a prepare() run in orchestrator_runs and, when it ended `awaiting_signature`, its execution ticket, in one
 * database transaction: either both exist or neither does. A `ticketId` given to the model therefore always refers
 * to a stored ticket. Throws when anything cannot be stored.
 */
export function recordPreparedRun(input: RecordPreparedRunInput): { readonly runId: string; readonly ticket?: ExecutionTicket } {
  const now = input.now ?? Date.now();
  return transaction(() => {
    const runId = saveOrchestratorRun({ run: input.run, raw: input.raw, context: input.context, now });
    if (input.run.result.status !== 'awaiting_signature') return { runId };
    const ticket = createExecutionTicket({ run: input.run, context: input.context, ttlMs: input.ttlMs, now });
    return { runId, ticket };
  });
}
