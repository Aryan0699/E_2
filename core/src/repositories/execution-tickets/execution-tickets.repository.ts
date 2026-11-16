import { execute, query, queryOne, transaction } from '../../db/index.js';
import {
  canTransition,
  isExecutionTicketStatus,
  isExpired,
  isTerminal,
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
    readonly code: 'not_awaiting_signature' | 'run_not_saved' | 'invalid_transition',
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
  simulated_block: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
  /** From orchestrator_runs.final_json (handoff.transactionRequests); null if the run row has none. */
  requests_json: string | null;
  /** From orchestrator_runs.final_json (simulation). */
  simulation_json: string | null;
  /** From orchestrator_runs.final_json (handoff.plan). */
  plan_json: string | null;
}

/** Columns stored on execution_tickets: status and progress only. The run's JSON is never copied here. */
const COLUMNS = 'id, user_id, session_id, request_id, status, intent_hash, chain_id, account_type, account_address, '
  + 'step_count, executed_steps, reason_code, simulated_block, created_at, updated_at, expires_at';

/**
 * A ticket as read: its own columns, plus the parts of its run's final_json the user reviews and the wallet sends.
 * json_extract returns only those parts, so the (possibly large) run record is not parsed on every read.
 */
const SELECT_TICKET = `SELECT ${COLUMNS.split(', ').map((column) => `t.${column}`).join(', ')},
       json_extract(r.final_json, '$.handoff.transactionRequests') AS requests_json,
       json_extract(r.final_json, '$.simulation') AS simulation_json,
       json_extract(r.final_json, '$.handoff.plan') AS plan_json
  FROM execution_tickets t
  JOIN orchestrator_runs r ON r.id = t.id`;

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
 * Starts execution of an `awaiting_signature` run: a new ticket in `awaiting_approval`. The ticket id is the run's
 * runId, which is also the `ticketId` in the model-facing result. The run must already be stored in
 * orchestrator_runs (use recordPreparedRun to store both in one transaction): the ticket reads its transaction
 * requests, plan and simulation from that run's final_json. Throws for any other kind of run, or an unsaved one.
 */
export function createExecutionTicket(input: CreateExecutionTicketInput): ExecutionTicket {
  const { run, context, ttlMs } = input;
  const handoff = run.hostOnly.handoff;
  if (run.result.status !== 'awaiting_signature' || handoff === undefined) {
    throw new ExecutionTicketError('not_awaiting_signature', 'only an awaiting_signature run can become a ticket');
  }
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new RangeError('ttlMs must be a positive integer');
  if (!queryOne(`SELECT 1 FROM orchestrator_runs WHERE id = ?`, [run.hostOnly.runId])) {
    throw new ExecutionTicketError('run_not_saved', 'save the run in orchestrator_runs before creating its ticket');
  }
  const now = input.now ?? Date.now();
  execute(
    `INSERT INTO execution_tickets (${COLUMNS})
     VALUES (@id, @userId, @sessionId, @requestId, 'awaiting_approval', @intentHash, @chainId, @accountType,
             @accountAddress, @stepCount, 0, NULL, @simulatedBlock, @now, @now, @expiresAt)`,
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
      simulatedBlock: handoff.simulatedBlock,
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
    if (changes !== 1) return undefined;
    const moved = read(id);
    // Entering a final state stores the execution's result in the same transaction: a finished ticket always has one.
    if (moved && isTerminal(moved.status)) recordExecutionResult(moved, now);
    return moved;
  });
}

// --- Results: one row per finished execution -------------------------------------------------------------------------

export type ExecutionResultStatus = Extract<ExecutionTicketStatus, 'succeeded' | 'failed' | 'rejected' | 'expired'>;

/** What happened to one step on chain (from execution_ticket_steps at the moment the execution finished). */
export interface ExecutionResultStep {
  readonly stepIndex: number;
  readonly txHash: string;
  readonly status: ExecutionStepStatus;
  readonly blockNumber: string | null;
  readonly nonce: number | null;
  readonly reasonCode: string | null;
}

/** result_json: the outcome of one execution. Real addresses: show it to the ticket's owner, never the model. */
export interface ExecutionResult {
  readonly ticketId: string;
  readonly requestId: string;
  readonly status: ExecutionResultStatus;
  readonly reasonCode: string | null;
  readonly chainId: number;
  readonly account: { readonly type: string; readonly address: string };
  readonly intentHash: string;
  readonly stepCount: number;
  readonly executedSteps: number;
  readonly steps: readonly ExecutionResultStep[];
  /** Unix milliseconds: when the ticket was created, and when it reached its final state. */
  readonly createdAt: number;
  readonly finishedAt: number;
}

export interface ExecutionResultRecord {
  /** The execution id (= ticketId = orchestrator_runs.id). */
  readonly ticketId: string;
  readonly status: ExecutionResultStatus;
  readonly result: ExecutionResult;
  readonly createdAt: number;
}

interface ResultRow {
  ticket_id: string;
  status: string;
  result_json: string;
  created_at: number;
}

function recordExecutionResult(ticket: ExecutionTicket, now: number): void {
  const result: ExecutionResult = {
    ticketId: ticket.id,
    requestId: ticket.requestId,
    status: ticket.status as ExecutionResultStatus,
    reasonCode: ticket.reasonCode,
    chainId: ticket.chainId,
    account: ticket.account,
    intentHash: ticket.intentHash,
    stepCount: ticket.stepCount,
    executedSteps: ticket.executedSteps,
    steps: listTicketSteps(ticket.id).map((step) => ({
      stepIndex: step.stepIndex,
      txHash: step.txHash,
      status: step.status,
      blockNumber: step.blockNumber,
      nonce: step.nonce,
      reasonCode: step.reasonCode,
    })),
    createdAt: ticket.createdAt,
    finishedAt: now,
  };
  execute(
    `INSERT INTO execution_results (ticket_id, status, result_json, created_at) VALUES (?, ?, ?, ?)`,
    [ticket.id, ticket.status, toJsonString(result), now],
  );
}

/** The result of a finished execution; undefined while it is still running (or for an unknown id). */
export function getExecutionResult(ticketId: string): ExecutionResultRecord | undefined {
  const row = queryOne<ResultRow>(
    `SELECT ticket_id, status, result_json, created_at FROM execution_results WHERE ticket_id = ?`,
    [ticketId],
  );
  return row ? toResult(row) : undefined;
}

/** Finished executions, newest first; optionally only one status. */
export function listExecutionResults(options: { readonly status?: ExecutionResultStatus; readonly limit?: number } = {}):
  ExecutionResultRecord[] {
  const limit = Number.isSafeInteger(options.limit) && options.limit! > 0 ? Math.min(options.limit!, 500) : 50;
  const rows = options.status === undefined
    ? query<ResultRow>(
      `SELECT ticket_id, status, result_json, created_at FROM execution_results ORDER BY created_at DESC LIMIT ?`,
      [limit],
    )
    : query<ResultRow>(
      `SELECT ticket_id, status, result_json, created_at FROM execution_results
        WHERE status = ? ORDER BY created_at DESC LIMIT ?`,
      [options.status, limit],
    );
  return rows.map(toResult);
}

function toResult(row: ResultRow): ExecutionResultRecord {
  return {
    ticketId: row.ticket_id,
    status: row.status as ExecutionResultStatus,
    result: fromJsonString<ExecutionResult>(row.result_json),
    createdAt: row.created_at,
  };
}

function read(id: string): ExecutionTicket | undefined {
  const row = queryOne<Row>(`${SELECT_TICKET} WHERE t.id = ?`, [id]);
  return row ? toTicket(row) : undefined;
}

function toTicket(row: Row): ExecutionTicket {
  if (!isExecutionTicketStatus(row.status)) throw new Error('unknown ticket status in database');
  if (row.requests_json === null) throw new Error('ticket run has no transaction requests in final_json');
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
