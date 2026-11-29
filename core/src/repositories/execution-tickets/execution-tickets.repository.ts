import { randomUUID } from 'node:crypto';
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
import type { TokenSpending } from '../../execution/token-spending.js';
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
  requests_json: string | null;
  simulation_json: string | null;
  plan_json: string | null;
}

/**
 * Reads ticket details by joining the execution reference table with the simulation results table.
 */
const SELECT_TICKET = `SELECT ref.execution_id AS id,
       ref.user_id,
       ref.session_id,
       r.request_id,
       ref.execution_status AS status,
       r.intent_hash,
       CAST(json_extract(r.final_json, '$.handoff.chainId') AS INTEGER) AS chain_id,
       json_extract(r.final_json, '$.handoff.account.type') AS account_type,
       json_extract(r.final_json, '$.handoff.account.address') AS account_address,
       ref.step_count,
       ref.executed_steps,
       ref.reason_code,
       json_extract(r.final_json, '$.handoff.simulatedBlock') AS simulated_block,
       ref.created_at,
       ref.updated_at,
       ref.expires_at,
       json_extract(r.final_json, '$.handoff.transactionRequests') AS requests_json,
       json_extract(r.final_json, '$.simulation') AS simulation_json,
       json_extract(r.final_json, '$.handoff.plan') AS plan_json
  FROM execution_trxn_reference ref
  JOIN simulation_results r ON r.id = ref.execution_id`;

export interface CreateExecutionTicketInput {
  readonly run: OrchestratorRun;
  readonly context: HostContext;
  readonly ttlMs: number;
  readonly now?: number;
}

/**
 * Starts execution of an `awaiting_signature` run: creates entries in `execution_trxn_reference`
 * and `trxn_status` for each step.
 */
export function createExecutionTicket(input: CreateExecutionTicketInput): ExecutionTicket {
  const { run, context, ttlMs } = input;
  const handoff = run.hostOnly.handoff;
  if (run.result.status !== 'awaiting_signature' || handoff === undefined) {
    throw new ExecutionTicketError('not_awaiting_signature', 'only an awaiting_signature run can become a ticket');
  }
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new RangeError('ttlMs must be a positive integer');
  if (!queryOne(`SELECT 1 FROM simulation_results WHERE id = ?`, [run.hostOnly.runId])) {
    throw new ExecutionTicketError('run_not_saved', 'save the run in simulation_results before creating its ticket');
  }
  const now = input.now ?? Date.now();
  const executionId = run.hostOnly.runId;
  const simulation = run.hostOnly.simulation;
  const stepCount = handoff.transactionRequests.length;

  transaction(() => {
    for (let i = 0; i < stepCount; i++) {
      const stepIndex = i + 1;
      const req = handoff.transactionRequests[i]!;
      const trxnId = `${executionId}:${stepIndex}`;
      const simStep = simulation?.steps?.[i];

      // Extract balance info from simulation if available
      const amountChange = simStep?.nativeChange ?? (req.value !== '0' ? `-${req.value}` : null);
      const balanceChangesJson = simStep?.tokenChanges && simStep.tokenChanges.length > 0 ? toJsonString(simStep.tokenChanges) : null;
      const gasFee = simStep?.gasCost ?? null;
      const gasUsed = simStep?.gasUsed ? Number(simStep.gasUsed) : null;

      execute(
        `INSERT INTO trxn_status (
           id, chain_id, to_address, value, data, status, tx_hash,
           gas_fee, gas_used, block_number, nonce, reason_code,
           asset_symbol, balance_before, balance_after, amount_change, balance_changes_json,
           created_at, updated_at
         ) VALUES (
           @id, @chainId, @toAddress, @value, @data, 'prepared', NULL,
           @gasFee, @gasUsed, NULL, NULL, NULL,
           'ETH', NULL, NULL, @amountChange, @balanceChangesJson,
           @now, @now
         )`,
        {
          id: trxnId,
          chainId: handoff.chainId,
          toAddress: req.to,
          value: req.value,
          data: req.data ?? null,
          gasFee,
          gasUsed,
          amountChange,
          balanceChangesJson,
          now,
        },
      );

      execute(
        `INSERT INTO execution_trxn_reference (
           execution_id, trxn_id, step_index, user_id, session_id, execution_status,
           step_count, executed_steps, reason_code, expires_at, created_at, updated_at
         ) VALUES (
           @executionId, @trxnId, @stepIndex, @userId, @sessionId, 'awaiting_approval',
           @stepCount, 0, NULL, @expiresAt, @now, @now
         )`,
        {
          executionId,
          trxnId,
          stepIndex,
          userId: context.userId,
          sessionId: context.sessionId,
          stepCount,
          expiresAt: now + ttlMs,
          now,
        },
      );
    }
  });

  const created = read(executionId);
  if (!created) throw new Error('ticket was not stored');
  return created;
}

export function getExecutionTicket(id: string, now: number = Date.now()): ExecutionTicket | undefined {
  const ticket = read(id);
  if (!ticket || !isExpired(ticket, now)) return ticket;
  return transitionExecutionTicket(id, { from: ticket.status, to: 'expired', reasonCode: 'ticket_expired', now })
    ?? read(id);
}

export interface TicketTransition {
  readonly from: ExecutionTicketStatus;
  readonly to: ExecutionTicketStatus;
  readonly executedSteps?: number;
  readonly reasonCode?: string;
  readonly now?: number;
}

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
      `UPDATE execution_trxn_reference
          SET execution_status = @to, executed_steps = @executedSteps, reason_code = @reasonCode, updated_at = @now
        WHERE execution_id = @id AND execution_status = @from`,
      { id, from, to, executedSteps, reasonCode, now },
    );
    if (changes < 1) return undefined;
    return read(id);
  });
}

// --- Results: execution outcomes computed from references and trxn_status ---------------------------------------------

export type ExecutionResultStatus = Extract<ExecutionTicketStatus, 'succeeded' | 'partially_succeeded' | 'failed' | 'rejected' | 'expired'>;

export interface ExecutionResultStep {
  readonly stepIndex: number;
  readonly txHash: string | null;
  readonly status: ExecutionStepStatus;
  readonly blockNumber: string | null;
  readonly nonce: number | null;
  readonly reasonCode: string | null;
}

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
  readonly createdAt: number;
  readonly finishedAt: number;
}

export interface ExecutionResultRecord {
  readonly ticketId: string;
  readonly status: ExecutionResultStatus;
  readonly result: ExecutionResult;
  readonly createdAt: number;
}

export function getExecutionResult(ticketId: string): ExecutionResultRecord | undefined {
  const ticket = read(ticketId);
  if (!ticket || !isTerminal(ticket.status)) return undefined;
  return {
    ticketId: ticket.id,
    status: ticket.status as ExecutionResultStatus,
    result: {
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
      finishedAt: ticket.updatedAt,
    },
    createdAt: ticket.updatedAt,
  };
}

export function listExecutionResults(options: { readonly status?: ExecutionResultStatus; readonly limit?: number } = {}):
  ExecutionResultRecord[] {
  const limit = Number.isSafeInteger(options.limit) && options.limit! > 0 ? Math.min(options.limit!, 500) : 50;
  const whereStatus = options.status === undefined ? '' : 'AND ref.execution_status = @status';
  const rows = query<{ execution_id: string }>(
    `SELECT DISTINCT ref.execution_id
       FROM execution_trxn_reference ref
      WHERE ref.execution_status IN ('succeeded', 'failed', 'rejected', 'expired')
        ${whereStatus}
      ORDER BY ref.created_at DESC
      LIMIT @limit`,
    { status: options.status, limit },
  );
  return rows.map((r) => getExecutionResult(r.execution_id)).filter((r): r is ExecutionResultRecord => r !== undefined);
}

function read(id: string): ExecutionTicket | undefined {
  const row = queryOne<Row>(`${SELECT_TICKET} WHERE ref.execution_id = ? LIMIT 1`, [id]);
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
    warnings: (() => {
      const review = queryOne<{ review_json: string | null }>("SELECT review_json FROM transaction_attempts WHERE simulation_id = ? AND status = 'published'", [row.id]);
      return review?.review_json ? (JSON.parse(review.review_json).warnings ?? []) : [];
    })(),
    reasonCode: row.reason_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

// --- Steps: transactions mapped through execution_trxn_reference and trxn_status -----------------------------------

interface StepRow {
  ticket_id: string;
  step_index: number;
  tx_hash: string | null;
  status: string;
  block_number: string | null;
  nonce: number | null;
  reason_code: string | null;
  created_at: number;
  updated_at: number;
}

const STEP_STATUSES: readonly ExecutionStepStatus[] = ['prepared', 'awaiting_wallet', 'skipped', 'submitted', 'confirmed', 'reverted', 'mismatch', 'failed'];

export function listTicketSteps(ticketId: string): ExecutionStepRecord[] {
  return query<StepRow>(
    `SELECT ref.execution_id AS ticket_id, ref.step_index, s.tx_hash, s.status, s.block_number,
            s.nonce, s.reason_code, s.created_at, s.updated_at
       FROM execution_trxn_reference ref
       JOIN trxn_status s ON s.id = ref.trxn_id
      WHERE ref.execution_id = ?
        AND (s.tx_hash IS NOT NULL OR s.status IN ('awaiting_wallet', 'skipped', 'failed'))
      ORDER BY ref.step_index`,
    [ticketId],
  ).map(toStep);
}

export function listPendingTicketSteps(): ExecutionStepRecord[] {
  return query<StepRow>(
    `SELECT ref.execution_id AS ticket_id, ref.step_index, s.tx_hash, s.status, s.block_number,
            s.nonce, s.reason_code, s.created_at, s.updated_at
       FROM execution_trxn_reference ref
       JOIN trxn_status s ON s.id = ref.trxn_id
      WHERE s.status = 'submitted'
      ORDER BY s.created_at, ref.execution_id`,
  ).map(toStep);
}

export type ClaimStepResult = 'claimed' | 'same' | 'step_taken' | 'hash_used';

export function claimTicketStep(input: {
  readonly ticketId: string;
  readonly stepIndex: number;
  readonly txHash: string;
  readonly claimId?: string;
  readonly now?: number;
}): ClaimStepResult {
  const txHash = input.txHash.toLowerCase();
  const now = input.now ?? Date.now();
  return transaction(() => {
    const existing = queryOne<{ tx_hash: string | null; status: string }>(
      `SELECT s.tx_hash, s.status
         FROM execution_trxn_reference ref
         JOIN trxn_status s ON s.id = ref.trxn_id
        WHERE ref.execution_id = ? AND ref.step_index = ?`,
      [input.ticketId, input.stepIndex],
    );
    if (!existing) return 'step_taken';
    if (existing.tx_hash) return existing.tx_hash === txHash ? 'same' : 'step_taken';
    const walletClaim = queryOne<{ claim_id: string }>('SELECT claim_id FROM execution_wallet_claims WHERE execution_id = ? AND step_index = ?', [input.ticketId, input.stepIndex]);
    if (walletClaim ? walletClaim.claim_id !== input.claimId : existing.status !== 'prepared' || input.claimId !== undefined) return 'step_taken';
    if (queryOne(`SELECT 1 FROM trxn_status WHERE tx_hash = ?`, [txHash])) return 'hash_used';
    const { changes } = execute(
      `UPDATE trxn_status
          SET status = 'submitted', tx_hash = @txHash, updated_at = @now
        WHERE id = (SELECT trxn_id FROM execution_trxn_reference WHERE execution_id = @ticketId AND step_index = @stepIndex)`,
      { ticketId: input.ticketId, stepIndex: input.stepIndex, txHash, now },
    );
    if (changes === 1) execute('DELETE FROM execution_wallet_claims WHERE execution_id = ? AND step_index = ?', [input.ticketId, input.stepIndex]);
    return changes === 1 ? 'claimed' : 'step_taken';
  });
}

export function settleTicketStep(input: {
  readonly ticketId: string;
  readonly stepIndex: number;
  readonly status: 'confirmed' | 'reverted' | 'mismatch' | 'failed';
  readonly txHash: string;
  readonly blockNumber: string | null;
  readonly nonce: number | null;
  readonly tokenSpending?: TokenSpending;
  readonly reasonCode?: string;
  readonly now?: number;
}): void {
  const now = input.now ?? Date.now();
  const { changes } = execute(
    `UPDATE trxn_status
        SET status = @status, tx_hash = @txHash, block_number = @blockNumber, nonce = @nonce,
            reason_code = @reasonCode, token_spending_json = @tokenSpending, updated_at = @now
      WHERE id = (SELECT trxn_id FROM execution_trxn_reference WHERE execution_id = @ticketId AND step_index = @stepIndex)
        AND status = 'submitted'`,
    {
      ticketId: input.ticketId,
      stepIndex: input.stepIndex,
      status: input.status,
      txHash: input.txHash.toLowerCase(),
      blockNumber: input.blockNumber,
      nonce: input.nonce,
      tokenSpending: input.status === 'confirmed' && input.tokenSpending !== undefined ? JSON.stringify(input.tokenSpending) : null,
      reasonCode: input.reasonCode === undefined ? null : safeReasonCode(input.reasonCode),
      now,
    },
  );
  if (changes !== 1) throw new ExecutionTicketError('invalid_transition', 'step is not waiting for verification');
}

export function releaseTicketStep(ticketId: string, stepIndex: number): void {
  execute(
    `UPDATE trxn_status
        SET status = 'prepared', tx_hash = NULL, block_number = NULL, nonce = NULL, token_spending_json = NULL, updated_at = ?
      WHERE id = (SELECT trxn_id FROM execution_trxn_reference WHERE execution_id = ? AND step_index = ?)
        AND status = 'submitted'`,
    [Date.now(), ticketId, stepIndex],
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

// --- Direct TrxnStatus query utilities -------------------------------------------------------------------------------

export interface TrxnStatusRecord {
  readonly id: string;
  readonly chainId: number;
  readonly toAddress: string;
  readonly value: string;
  readonly data: string | null;
  readonly status: string;
  readonly txHash: string | null;
  readonly gasFee: string | null;
  readonly gasUsed: number | null;
  readonly blockNumber: string | null;
  readonly nonce: number | null;
  readonly reasonCode: string | null;
  readonly assetSymbol: string;
  readonly balanceBefore: string | null;
  readonly balanceAfter: string | null;
  readonly amountChange: string | null;
  readonly balanceChangesJson: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export function getTrxnStatus(id: string): TrxnStatusRecord | undefined {
  return queryOne<TrxnStatusRecord>(
    `SELECT id, chain_id AS chainId, to_address AS toAddress, value, data, status, tx_hash AS txHash,
            gas_fee AS gasFee, gas_used AS gasUsed, block_number AS blockNumber, nonce, reason_code AS reasonCode,
            asset_symbol AS assetSymbol, balance_before AS balanceBefore, balance_after AS balanceAfter,
            amount_change AS amountChange, balance_changes_json AS balanceChangesJson, created_at AS createdAt,
            updated_at AS updatedAt
       FROM trxn_status WHERE id = ?`,
    [id],
  );
}

export function listTrxnForExecution(executionId: string): TrxnStatusRecord[] {
  return query<TrxnStatusRecord>(
    `SELECT s.id, s.chain_id AS chainId, s.to_address AS toAddress, s.value, s.data, s.status, s.tx_hash AS txHash,
            s.gas_fee AS gasFee, s.gas_used AS gasUsed, s.block_number AS blockNumber, s.nonce, s.reason_code AS reasonCode,
            s.asset_symbol AS assetSymbol, s.balance_before AS balanceBefore, s.balance_after AS balanceAfter,
            s.amount_change AS amountChange, s.balance_changes_json AS balanceChangesJson, s.created_at AS createdAt,
            s.updated_at AS updatedAt
       FROM execution_trxn_reference ref
       JOIN trxn_status s ON s.id = ref.trxn_id
      WHERE ref.execution_id = ?
      ORDER BY ref.step_index`,
    [executionId],
  );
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
  claimWallet: (ticket, stepIndex, requestId, now) => transaction(() => {
    const current = getExecutionTicket(ticket.id, now);
    if (!current || !['awaiting_approval', 'approved', 'executing'].includes(current.status)) return undefined;
    const existing = queryOne<{ execution_id: string; step_index: number; request_id: string; claim_id: string }>(
      'SELECT * FROM execution_wallet_claims WHERE chain_id = ? AND wallet_address = ?', [ticket.chainId, ticket.account.address.toLowerCase()]);
    if (existing) {
      if (existing.execution_id === ticket.id && existing.step_index === stepIndex && existing.request_id === requestId) return { claimId: existing.claim_id };
      const owner = queryOne<{ user_id: string }>('SELECT user_id FROM execution_trxn_reference WHERE execution_id = ? AND step_index = ?', [existing.execution_id, existing.step_index]);
      return owner?.user_id === ticket.userId ? { blockingTicket: { ticketId: existing.execution_id, stepIndex: existing.step_index } } : undefined;
    }
    const row = queryOne<{ status: string }>('SELECT status FROM trxn_status WHERE id = (SELECT trxn_id FROM execution_trxn_reference WHERE execution_id = ? AND step_index = ?)', [ticket.id, stepIndex]);
    if (row?.status !== 'prepared') return undefined;
    if (current.status === 'awaiting_approval') transitionExecutionTicket(ticket.id, { from: 'awaiting_approval', to: 'approved', now });
    const claimId = randomUUID();
    execute('INSERT INTO execution_wallet_claims VALUES (?, ?, ?, ?, ?, ?, ?)', [ticket.chainId, ticket.account.address.toLowerCase(), ticket.id, stepIndex, requestId, claimId, now]);
    execute("UPDATE trxn_status SET status = 'awaiting_wallet', updated_at = ? WHERE id = (SELECT trxn_id FROM execution_trxn_reference WHERE execution_id = ? AND step_index = ?)", [now, ticket.id, stepIndex]);
    return { claimId };
  }),
  finishWallet: (ticketId, stepIndex, claimId, action, now) => transaction(() => {
    const claim = queryOne('SELECT 1 FROM execution_wallet_claims WHERE execution_id = ? AND step_index = ? AND claim_id = ?', [ticketId, stepIndex, claimId]);
    if (!claim) return false;
    execute("UPDATE trxn_status SET status = ?, reason_code = ?, updated_at = ? WHERE id = (SELECT trxn_id FROM execution_trxn_reference WHERE execution_id = ? AND step_index = ?) AND status = 'awaiting_wallet'", [action === 'skip' ? 'skipped' : 'prepared', action === 'skip' ? 'wallet_rejected' : null, now, ticketId, stepIndex]);
    execute('DELETE FROM execution_wallet_claims WHERE claim_id = ?', [claimId]);
    return true;
  }),
  skipPrepared: (ticketId, reasonCode, now) => {
    execute("UPDATE trxn_status SET status = 'skipped', reason_code = ?, updated_at = ? WHERE id IN (SELECT trxn_id FROM execution_trxn_reference WHERE execution_id = ?) AND status = 'prepared'", [reasonCode, now, ticketId]);
  },
};
