import { execute, queryOne, transaction } from '../../db/index.js';
import {
  canTransition,
  isExecutionTicketStatus,
  isExpired,
  type ExecutionTicket,
  type ExecutionTicketStatus,
} from '../../domain/execution-ticket.js';
import type { TransactionRequest } from '../../domain/transaction-request.js';
import type { HostContext, OrchestratorRun } from '../../orchestrator/index.js';
import { safeReasonCode } from '../../orchestrator/index.js';
import { fromJsonString, toJsonString } from '../orchestrator-runs/run-json.js';

export class ExecutionTicketError extends Error {
  constructor(
    readonly code: 'not_awaiting_signature' | 'invalid_transition',
    message: string,
  ) {
    super(message);
    this.name = 'ExecutionTicketError';
  }
}

interface Row {
  id: string;
  user_id: string;
  session_id: string;
  request_id: string;
  status: string;
  intent_hash: string;
  chain_id: number;
  account_type: string;
  account_address: string;
  step_count: number;
  executed_steps: number;
  reason_code: string | null;
  requests_json: string;
  created_at: number;
  updated_at: number;
  expires_at: number;
}

const COLUMNS = 'id, user_id, session_id, request_id, status, intent_hash, chain_id, account_type, account_address, '
  + 'step_count, executed_steps, reason_code, requests_json, created_at, updated_at, expires_at';

export interface CreateExecutionTicketInput {
  /** What Orchestrator.prepare() returned. Only an `awaiting_signature` run with a handoff makes a ticket. */
  readonly run: OrchestratorRun;
  /** The same trusted host context passed to prepare(): the ticket's owner. */
  readonly context: HostContext;
  /** How long the ticket waits for approval and the first transaction (config: execution.ticketTtlMs). */
  readonly ttlMs: number;
  readonly now?: number;
}

/**
 * Stores the handoff of an `awaiting_signature` run as a new ticket in `awaiting_approval`. The ticket id is the
 * run's runId, which is also the `ticketId` in the model-facing result. Throws for any other kind of run.
 */
export function createExecutionTicket(input: CreateExecutionTicketInput): ExecutionTicket {
  const { run, context, ttlMs } = input;
  const handoff = run.hostOnly.handoff;
  if (run.result.status !== 'awaiting_signature' || handoff === undefined) {
    throw new ExecutionTicketError('not_awaiting_signature', 'only an awaiting_signature run can become a ticket');
  }
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new RangeError('ttlMs must be a positive integer');
  const now = input.now ?? Date.now();
  execute(
    `INSERT INTO execution_tickets (${COLUMNS})
     VALUES (@id, @userId, @sessionId, @requestId, 'awaiting_approval', @intentHash, @chainId, @accountType,
             @accountAddress, @stepCount, 0, NULL, @requests, @now, @now, @expiresAt)`,
    {
      id: run.hostOnly.runId,
      userId: context.userId,
      sessionId: context.sessionId,
      requestId: run.result.requestId,
      intentHash: handoff.intentHash,
      chainId: handoff.chainId,
      accountType: handoff.account.type,
      accountAddress: handoff.account.address,
      stepCount: handoff.transactionRequests.length,
      requests: toJsonString(handoff.transactionRequests),
      now,
      expiresAt: now + ttlMs,
    },
  );
  const created = read(run.hostOnly.runId);
  if (!created) throw new Error('ticket was not stored');
  return created;
}

/**
 * Reads a ticket. A ticket past its expiry that has not started sending is moved to `expired` first, so callers
 * always see its real state.
 */
export function getExecutionTicket(id: string, now: number = Date.now()): ExecutionTicket | undefined {
  const ticket = read(id);
  if (!ticket || !isExpired(ticket, now)) return ticket;
  return transitionExecutionTicket(id, { from: ticket.status, to: 'expired', reasonCode: 'ticket_expired', now })
    ?? read(id);
}

export interface TicketTransition {
  /** The status the caller last saw. The change applies only if the ticket is still in it (compare-and-set). */
  readonly from: ExecutionTicketStatus;
  readonly to: ExecutionTicketStatus;
  /** New count of steps confirmed on chain; unchanged when omitted. Never decreases. */
  readonly executedSteps?: number;
  /** Stable lower_snake_case code; anything else is stored as `invalid_reason_code`. */
  readonly reasonCode?: string;
  readonly now?: number;
}

/**
 * Moves a ticket from `from` to `to`, atomically. Returns the updated ticket, or undefined when the ticket is
 * missing or no longer in `from` (someone else moved it first; read it again). Throws on a move the state machine
 * forbids, on an executedSteps that would go backwards or past the step count, and on approving or starting an
 * expired ticket.
 */
export function transitionExecutionTicket(id: string, change: TicketTransition): ExecutionTicket | undefined {
  const { from, to } = change;
  if (!canTransition(from, to)) {
    throw new ExecutionTicketError('invalid_transition', `cannot move a ticket from ${from} to ${to}`);
  }
  const now = change.now ?? Date.now();
  return transaction(() => {
    const current = read(id);
    if (!current || current.status !== from) return undefined;
    if (to !== 'expired' && to !== 'rejected' && isExpired(current, now)) {
      throw new ExecutionTicketError('invalid_transition', 'the ticket has expired');
    }
    const executedSteps = change.executedSteps ?? current.executedSteps;
    if (!Number.isSafeInteger(executedSteps) || executedSteps < current.executedSteps || executedSteps > current.stepCount) {
      throw new ExecutionTicketError('invalid_transition', 'executedSteps must not decrease or exceed the step count');
    }
    const reasonCode = change.reasonCode === undefined ? current.reasonCode : safeReasonCode(change.reasonCode);
    const { changes } = execute(
      `UPDATE execution_tickets
          SET status = @to, executed_steps = @executedSteps, reason_code = @reasonCode, updated_at = @now
        WHERE id = @id AND status = @from`,
      { id, from, to, executedSteps, reasonCode, now },
    );
    return changes === 1 ? read(id) : undefined;
  });
}

function read(id: string): ExecutionTicket | undefined {
  const row = queryOne<Row>(`SELECT ${COLUMNS} FROM execution_tickets WHERE id = ?`, [id]);
  return row ? toTicket(row) : undefined;
}

function toTicket(row: Row): ExecutionTicket {
  if (!isExecutionTicketStatus(row.status)) throw new Error('unknown ticket status in database');
  return {
    id: row.id,
    userId: row.user_id,
    sessionId: row.session_id,
    requestId: row.request_id,
    status: row.status,
    intentHash: row.intent_hash as ExecutionTicket['intentHash'],
    chainId: row.chain_id,
    account: { type: row.account_type, address: row.account_address },
    transactionRequests: fromJsonString<TransactionRequest[]>(row.requests_json),
    stepCount: row.step_count,
    executedSteps: row.executed_steps,
    reasonCode: row.reason_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}
