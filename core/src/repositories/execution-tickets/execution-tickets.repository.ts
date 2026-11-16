import { execute, query, queryOne, transaction } from '../../db/index.js';
import {
  canTransition,
  isExecutionTicketStatus,
  isExpired,
  type ExecutionStepRecord,
  type ExecutionStepStatus,
  type ExecutionTicket,
  type ExecutionTicketStatus,
} from '../../domain/execution-ticket.js';
import type { TransactionRequest } from '../../domain/transaction-request.js';
import type { SimulationSummary } from '../../orchestrator/simulation-summary.js';
import type { StepPlan } from '../../orchestrator/orchestrator.result.js';
import type { ExecutionTicketStore } from '../../execution/execution.types.js';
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
  simulated_block: string | null;
  simulation_json: string | null;
  plan_json: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
}

const COLUMNS = 'id, user_id, session_id, request_id, status, intent_hash, chain_id, account_type, account_address, '
  + 'step_count, executed_steps, reason_code, requests_json, simulated_block, simulation_json, plan_json, created_at, updated_at, expires_at';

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
             @accountAddress, @stepCount, 0, NULL, @requests, @simulatedBlock, @simulation, @plan, @now, @now, @expiresAt)`,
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
      simulatedBlock: handoff.simulatedBlock,
      simulation: run.hostOnly.simulation === undefined ? null : toJsonString(run.hostOnly.simulation),
      plan: toJsonString(handoff.plan),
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
    simulatedBlock: row.simulated_block,
    simulation: row.simulation_json === null ? null : fromJsonString<SimulationSummary>(row.simulation_json),
    plan: row.plan_json === null ? null : fromJsonString<StepPlan>(row.plan_json),
    transactionRequests: fromJsonString<TransactionRequest[]>(row.requests_json),
    stepCount: row.step_count,
    executedSteps: row.executed_steps,
    reasonCode: row.reason_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

// --- Steps: the transaction the user's wallet sent for each step ----------------------------------------------------

interface StepRow {
  ticket_id: string;
  step_index: number;
  tx_hash: string;
  status: string;
  block_number: string | null;
  nonce: number | null;
  reason_code: string | null;
  created_at: number;
  updated_at: number;
}

const STEP_COLUMNS = 'ticket_id, step_index, tx_hash, status, block_number, nonce, reason_code, created_at, updated_at';
const STEP_STATUSES: readonly ExecutionStepStatus[] = ['submitted', 'confirmed', 'reverted', 'mismatch'];

/** The ticket's step records, in step order. */
export function listTicketSteps(ticketId: string): ExecutionStepRecord[] {
  return query<StepRow>(
    `SELECT ${STEP_COLUMNS} FROM execution_ticket_steps WHERE ticket_id = ? ORDER BY step_index`,
    [ticketId],
  ).map(toStep);
}

/** Every step still waiting for the chain, across all tickets, oldest first. */
export function listPendingTicketSteps(): ExecutionStepRecord[] {
  return query<StepRow>(
    `SELECT ${STEP_COLUMNS} FROM execution_ticket_steps WHERE status = 'submitted' ORDER BY created_at, ticket_id`,
  ).map(toStep);
}

/**
 * - `claimed`: the hash is now recorded for this step (status `submitted`).
 * - `same`: this step already holds this hash and is still `submitted` (a retry while the transaction is pending).
 * - `step_taken`: this step already holds another hash, or was already settled.
 * - `hash_used`: the hash is recorded for another step or ticket.
 */
export type ClaimStepResult = 'claimed' | 'same' | 'step_taken' | 'hash_used';

/** Records `txHash` (lowercased) as the transaction sent for one step, atomically. */
export function claimTicketStep(input: {
  readonly ticketId: string;
  readonly stepIndex: number;
  readonly txHash: string;
  readonly now?: number;
}): ClaimStepResult {
  const txHash = input.txHash.toLowerCase();
  const now = input.now ?? Date.now();
  return transaction(() => {
    const existing = queryOne<StepRow>(
      `SELECT ${STEP_COLUMNS} FROM execution_ticket_steps WHERE ticket_id = ? AND step_index = ?`,
      [input.ticketId, input.stepIndex],
    );
    if (existing) return existing.tx_hash === txHash && existing.status === 'submitted' ? 'same' : 'step_taken';
    if (queryOne(`SELECT 1 FROM execution_ticket_steps WHERE tx_hash = ?`, [txHash])) return 'hash_used';
    execute(
      `INSERT INTO execution_ticket_steps (${STEP_COLUMNS})
       VALUES (?, ?, ?, 'submitted', NULL, NULL, NULL, ?, ?)`,
      [input.ticketId, input.stepIndex, txHash, now, now],
    );
    return 'claimed';
  });
}

/** Records what the chain says about a submitted step. `txHash` replaces the stored hash (a replacement). */
export function settleTicketStep(input: {
  readonly ticketId: string;
  readonly stepIndex: number;
  readonly status: Exclude<ExecutionStepStatus, 'submitted'>;
  readonly txHash: string;
  readonly blockNumber: string;
  readonly nonce: number;
  readonly reasonCode?: string;
  readonly now?: number;
}): void {
  const { changes } = execute(
    `UPDATE execution_ticket_steps
        SET status = ?, tx_hash = ?, block_number = ?, nonce = ?, reason_code = ?, updated_at = ?
      WHERE ticket_id = ? AND step_index = ? AND status = 'submitted'`,
    [
      input.status,
      input.txHash.toLowerCase(),
      input.blockNumber,
      input.nonce,
      input.reasonCode === undefined ? null : safeReasonCode(input.reasonCode),
      input.now ?? Date.now(),
      input.ticketId,
      input.stepIndex,
    ],
  );
  if (changes !== 1) throw new ExecutionTicketError('invalid_transition', 'step is not waiting for verification');
}

/** Forgets a submitted step whose hash turned out not to belong to this ticket, so the right one can be sent. */
export function releaseTicketStep(ticketId: string, stepIndex: number): void {
  execute(
    `DELETE FROM execution_ticket_steps WHERE ticket_id = ? AND step_index = ? AND status = 'submitted'`,
    [ticketId, stepIndex],
  );
}

function toStep(row: StepRow): ExecutionStepRecord {
  const status = STEP_STATUSES.find((value) => value === row.status);
  if (!status) throw new Error('unknown step status in database');
  return {
    ticketId: row.ticket_id,
    stepIndex: row.step_index,
    txHash: row.tx_hash,
    status,
    blockNumber: row.block_number,
    nonce: row.nonce,
    reasonCode: row.reason_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** The SQLite store as the execution service's ExecutionTicketStore. */
export const executionTicketStore: ExecutionTicketStore = {
  get: (id, now) => getExecutionTicket(id, now),
  transition: (id, change) => transitionExecutionTicket(id, change),
  listSteps: (ticketId) => listTicketSteps(ticketId),
  listPendingSteps: () => listPendingTicketSteps(),
  claimStep: (input) => claimTicketStep(input),
  settleStep: (input) => settleTicketStep(input),
  releaseStep: (ticketId, stepIndex) => releaseTicketStep(ticketId, stepIndex),
};
