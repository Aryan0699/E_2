import type { TokenSpending } from '../../execution/token-spending.js';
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
import type {
  BlockingWalletClaim,
  ExecutionTicketStore,
  ReleaseAttemptResult,
} from '../../execution/execution.types.js';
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
  autopay_session_ref: string | null;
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
       json_extract(r.final_json, '$.handoff.plan') AS plan_json,
       json_extract(r.final_json, '$.autopay.sessionId') AS autopay_session_ref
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
  readonly txHash: string;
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
      steps: listTicketSteps(ticket.id)
        .filter((step): step is ExecutionStepRecord & { readonly txHash: string } => step.txHash !== null)
        .map((step) => ({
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
    executionMode: row.autopay_session_ref ? 'autopay' : 'wallet',
    autopaySessionRef: row.autopay_session_ref ?? null,
    simulation: row.simulation_json === null ? null : fromJsonString<SimulationSummary>(row.simulation_json),
    plan: row.plan_json ? fromJsonString(row.plan_json) : null,
    warnings: (() => { if (!queryOne("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'transaction_attempts'")) return []; const rowReview = queryOne<{ review_json: string }>("SELECT review_json FROM transaction_attempts WHERE simulation_id = ? AND status = 'published'", [row.id]); return rowReview ? JSON.parse(rowReview.review_json).warnings ?? [] : []; })(),
    transactionRequests: fromJsonString<TransactionRequest[]>(row.requests_json),
    stepCount: row.step_count,
    executedSteps: row.executed_steps,
    reasonCode: row.reason_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

// --- Steps: transactions mapped through execution_trxn_reference and trxn_status -----------------------------------

interface StepRow {
  attempt_id: string | null;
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

const STEP_STATUSES: readonly ExecutionStepStatus[] = ['claiming', 'signing', 'submitted', 'confirmed', 'reverted', 'mismatch', 'skipped', 'failed'];

export function listTicketSteps(ticketId: string): ExecutionStepRecord[] {
  return query<StepRow>(
    `SELECT ref.execution_id AS ticket_id, ref.step_index, s.tx_hash, s.status, s.block_number,
            s.attempt_id,
            s.nonce, s.reason_code, s.created_at, s.updated_at
       FROM execution_trxn_reference ref
       JOIN trxn_status s ON s.id = ref.trxn_id
      WHERE ref.execution_id = ?
        AND (s.tx_hash IS NOT NULL OR s.status IN ('claiming', 'signing', 'skipped', 'failed'))
      ORDER BY ref.step_index`,
    [ticketId],
  ).map(toStep);
}

export type ClaimStepResult = 'claimed' | 'same' | 'step_taken' | 'hash_used';

export function claimStepForBroadcast(input: {
  readonly attemptId: string;
  readonly replaces?: string;
  readonly ticketId: string;
  readonly stepIndex: number;
  readonly now?: number;
}): 'claimed' | 'step_taken' | 'wallet_busy' {
  const now = input.now ?? Date.now();
  return transaction(() => {
    const ticket = getExecutionTicket(input.ticketId, now);
    if (!ticket) return 'step_taken';
    // Signing rows survive restarts and invalid-hash recovery even if their claim predates this table.
    const unresolved = query<{ execution_id: string; step_index: number }>(`SELECT ref.execution_id, ref.step_index
      FROM execution_trxn_reference ref JOIN trxn_status s ON s.id=ref.trxn_id
      JOIN simulation_results sim ON sim.id=ref.execution_id
      WHERE s.status='signing' AND s.chain_id=?
        AND lower(json_extract(sim.final_json, '$.handoff.account.address'))=?`, [ticket.chainId, ticket.account.address.toLowerCase()]);
    if (unresolved.some((row) => row.execution_id !== input.ticketId || row.step_index !== input.stepIndex)) return 'wallet_busy';
    const active = queryOne<{ execution_id: string; step_index: number; claim_id: string }>('SELECT * FROM execution_wallet_claims WHERE chain_id = ? AND wallet_address = ?', [ticket.chainId, ticket.account.address.toLowerCase()]);
    if (active?.execution_id === input.ticketId && active.step_index === input.stepIndex && active.claim_id !== input.replaces) return 'step_taken';
    if (active && !(active.execution_id === input.ticketId && active.step_index === input.stepIndex && active.claim_id === input.replaces)) return 'wallet_busy';
    const { changes } = execute(
      `UPDATE trxn_status
          SET status = 'claiming', attempt_id = @attemptId, updated_at = @now
        WHERE id = (SELECT trxn_id FROM execution_trxn_reference WHERE execution_id = @ticketId AND step_index = @stepIndex)
          AND tx_hash IS NULL
          AND (status = 'prepared' OR (status = 'claiming' AND attempt_id = @replaces))`,
      { ticketId: input.ticketId, stepIndex: input.stepIndex, now, attemptId: input.attemptId, replaces: input.replaces ?? null },
    );
    if (changes === 1) execute('INSERT OR REPLACE INTO execution_wallet_claims VALUES (?, ?, ?, ?, ?, ?, ?)', [ticket.chainId, ticket.account.address.toLowerCase(), ticket.id, input.stepIndex, input.attemptId, input.attemptId, now]);
    return changes === 1 ? 'claimed' : 'step_taken';
  });
}

export function claimTicketStep(input: {
  readonly attemptId?: string;
  readonly ticketId: string;
  readonly stepIndex: number;
  readonly txHash: string;
  readonly now?: number;
}): ClaimStepResult {
  const txHash = input.txHash.toLowerCase();
  const now = input.now ?? Date.now();
  return transaction(() => {
    const existing = queryOne<{ tx_hash: string | null; status: string; attempt_id: string | null }>(
      `SELECT s.tx_hash, s.status, s.attempt_id
         FROM execution_trxn_reference ref
         JOIN trxn_status s ON s.id = ref.trxn_id
        WHERE ref.execution_id = ? AND ref.step_index = ?`,
      [input.ticketId, input.stepIndex],
    );
    if (!existing || existing.attempt_id !== (input.attemptId ?? null)) return 'step_taken';
    if (existing.tx_hash) {
      return existing.tx_hash === txHash && existing.status === 'submitted' ? 'same' : 'step_taken';
    }
    if (existing.status !== 'signing' || !input.attemptId) return 'step_taken';
    if (queryOne(`SELECT 1 FROM trxn_status WHERE tx_hash = ?`, [txHash])) return 'hash_used';
    const { changes } = execute(
      `UPDATE trxn_status
          SET status = 'submitted', tx_hash = @txHash, updated_at = @now
        WHERE id = (SELECT trxn_id FROM execution_trxn_reference WHERE execution_id = @ticketId AND step_index = @stepIndex)
          AND status = 'signing' AND attempt_id = @attemptId`,
      { ticketId: input.ticketId, stepIndex: input.stepIndex, txHash, now, attemptId: input.attemptId },
    );
    if (changes === 1) execute('DELETE FROM execution_wallet_claims WHERE execution_id = ? AND step_index = ?', [input.ticketId, input.stepIndex]);
    return changes === 1 ? 'claimed' : 'step_taken';
  });
}

export function settleTicketStep(input: {
  readonly expectedHash?: string;
  readonly ticketId: string;
  readonly stepIndex: number;
  readonly status: 'confirmed' | 'reverted' | 'mismatch';
  readonly tokenSpending?: TokenSpending;
  readonly txHash: string;
  readonly blockNumber: string;
  readonly nonce: number;
  readonly reasonCode?: string;
  readonly now?: number;
}): void {
  const now = input.now ?? Date.now();
  const { changes } = execute(
    `UPDATE trxn_status
        SET status = @status, tx_hash = @txHash, block_number = @blockNumber, nonce = @nonce,
            reason_code = @reasonCode, token_spending_json = @tokenSpending, updated_at = @now
      WHERE id = (SELECT trxn_id FROM execution_trxn_reference WHERE execution_id = @ticketId AND step_index = @stepIndex)
        AND status = 'submitted' AND (@expectedHash IS NULL OR tx_hash = @expectedHash)`,
    {
      ticketId: input.ticketId,
      stepIndex: input.stepIndex,
      status: input.status,
      txHash: input.txHash.toLowerCase(),
      blockNumber: input.blockNumber,
      nonce: input.nonce,
      reasonCode: input.reasonCode === undefined ? null : safeReasonCode(input.reasonCode),
      now,
      tokenSpending: input.status === 'confirmed' && input.tokenSpending !== undefined ? JSON.stringify(input.tokenSpending) : null,
      expectedHash: input.expectedHash ?? null,
    },
  );
  if (changes !== 1) throw new ExecutionTicketError('invalid_transition', 'step is not waiting for verification');
}

export function releaseTicketStep(ticketId: string, stepIndex: number): void {
  execute(
    `UPDATE trxn_status
        SET status = 'signing', tx_hash = NULL,
            block_number = NULL, nonce = NULL, updated_at = ?
      WHERE id = (SELECT trxn_id FROM execution_trxn_reference WHERE execution_id = ? AND step_index = ?)
        AND status = 'submitted'`,
    [Date.now(), ticketId, stepIndex],
  );
}

function toStep(row: StepRow): ExecutionStepRecord {
  const status = STEP_STATUSES.find((value) => value === row.status);
  if (!status) throw new Error('unknown step status in database');
  return {
    attemptId: row.attempt_id,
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
  listSubmittedSteps: (userId) => query(
    `SELECT ref.execution_id AS ticketId, ref.step_index AS stepIndex
       FROM execution_trxn_reference ref JOIN trxn_status step ON step.id = ref.trxn_id
      WHERE ref.user_id = ? AND ref.execution_status = 'executing'
        AND step.status = 'submitted' AND step.tx_hash IS NOT NULL`, [userId],
  ),
  atomic: transaction,
  authorizeWallet: (ticketId, stepIndex, attemptId) => execute(
    `UPDATE trxn_status SET status = 'signing'
      WHERE id = (SELECT trxn_id FROM execution_trxn_reference WHERE execution_id = ? AND step_index = ?)
        AND status = 'claiming' AND attempt_id = ?`,
    [ticketId, stepIndex, attemptId],
  ).changes === 1,
  releaseAttempt: (ticketId, stepIndex, attemptId, _authorized, now = Date.now()) => transaction(() => {
    const changes = execute(`UPDATE trxn_status SET status = 'prepared', attempt_id = NULL, updated_at = ?
      WHERE id = (SELECT trxn_id FROM execution_trxn_reference WHERE execution_id = ? AND step_index = ?)
        AND status IN ('claiming', 'signing') AND attempt_id = ? AND tx_hash IS NULL`, [now, ticketId, stepIndex, attemptId]).changes;
    if (changes === 1) execute('DELETE FROM execution_wallet_claims WHERE execution_id = ? AND step_index = ? AND claim_id = ?', [ticketId, stepIndex, attemptId]);
    return changes === 1;
  }),
  releaseAttemptIdempotent: (ticketId, stepIndex, attemptId, walletRejected = false, now = Date.now()): ReleaseAttemptResult => transaction(() => {
    const existing = queryOne<{ status: string; attempt_id: string | null; tx_hash: string | null; reason_code: string | null }>(
      `SELECT s.status, s.attempt_id, s.tx_hash, s.reason_code
         FROM execution_trxn_reference ref
         JOIN trxn_status s ON s.id = ref.trxn_id
        WHERE ref.execution_id = ? AND ref.step_index = ?`,
      [ticketId, stepIndex],
    );
    if (!existing || existing.tx_hash !== null) return 'invalid_state';
    if ((existing.status === 'claiming' || existing.status === 'signing') && existing.attempt_id === attemptId) {
      const changes = execute(
        `UPDATE trxn_status SET status = 'prepared', attempt_id = NULL, updated_at = ?
          WHERE id = (SELECT trxn_id FROM execution_trxn_reference WHERE execution_id = ? AND step_index = ?)
            AND status IN ('claiming', 'signing') AND attempt_id = ? AND tx_hash IS NULL`,
        [now, ticketId, stepIndex, attemptId],
      ).changes;
      if (changes === 1) {
        execute('DELETE FROM execution_wallet_claims WHERE execution_id = ? AND step_index = ? AND claim_id = ?', [ticketId, stepIndex, attemptId]);
        return 'released';
      }
      return 'invalid_state';
    }
    if (existing.attempt_id === null) {
      if (walletRejected && existing.status === 'skipped' && existing.reason_code === 'wallet_rejected') {
        return 'already_released';
      }
      if (!walletRejected && existing.status === 'prepared') {
        return 'already_released';
      }
    }
    return 'invalid_state';
  }),
  getActiveWalletClaim: (chainId, walletAddress, userId): BlockingWalletClaim | undefined => {
    const normalized = walletAddress.toLowerCase();
    const claimRow = queryOne<{
      execution_id: string;
      step_index: number;
      claim_id: string;
      status: string;
      chain_id: number;
      wallet_address: string;
      created_at: number;
      user_id: string;
    }>(
      `SELECT c.execution_id, c.step_index, c.claim_id, s.status, c.chain_id, c.wallet_address, c.created_at, ref.user_id
         FROM execution_wallet_claims c
         JOIN execution_trxn_reference ref ON ref.execution_id = c.execution_id AND ref.step_index = c.step_index
         JOIN trxn_status s ON s.id = ref.trxn_id
        WHERE c.chain_id = ? AND c.wallet_address = ?
        LIMIT 1`,
      [chainId, normalized],
    );
    if (claimRow) {
      if (userId !== undefined && claimRow.user_id !== userId) return undefined;
      if (claimRow.status === 'claiming' || claimRow.status === 'signing') {
        return {
          ticketId: claimRow.execution_id,
          stepIndex: claimRow.step_index,
          attemptId: claimRow.claim_id,
          status: claimRow.status,
          chainId: claimRow.chain_id,
          walletAddress: claimRow.wallet_address,
          createdAt: claimRow.created_at,
        };
      }
    }
    const signingRow = queryOne<{
      execution_id: string;
      step_index: number;
      attempt_id: string | null;
      chain_id: number;
      created_at: number;
      user_id: string;
    }>(
      `SELECT ref.execution_id, ref.step_index, s.attempt_id, s.chain_id, s.updated_at AS created_at, ref.user_id
         FROM execution_trxn_reference ref
         JOIN trxn_status s ON s.id = ref.trxn_id
         JOIN simulation_results sim ON sim.id = ref.execution_id
        WHERE s.status = 'signing' AND s.chain_id = ?
          AND lower(json_extract(sim.final_json, '$.handoff.account.address')) = ?
        LIMIT 1`,
      [chainId, normalized],
    );
    if (!signingRow || !signingRow.attempt_id) return undefined;
    if (userId !== undefined && signingRow.user_id !== userId) return undefined;
    return {
      ticketId: signingRow.execution_id,
      stepIndex: signingRow.step_index,
      attemptId: signingRow.attempt_id,
      status: 'signing',
      chainId: signingRow.chain_id,
      walletAddress: normalized,
      createdAt: signingRow.created_at,
    };
  },
  listUnresolvedSigningSteps: () => query<{ ticketId: string; stepIndex: number }>(
    `SELECT ref.execution_id AS ticketId, ref.step_index AS stepIndex
       FROM execution_trxn_reference ref
       JOIN trxn_status step ON step.id = ref.trxn_id
      WHERE ref.execution_status = 'executing'
        AND step.status = 'signing' AND step.tx_hash IS NULL`,
  ),
  listPendingSteps: () => query<StepRow>(`SELECT ref.execution_id AS ticket_id, ref.step_index, s.* FROM execution_trxn_reference ref JOIN trxn_status s ON s.id = ref.trxn_id WHERE s.status = 'submitted' AND s.tx_hash IS NOT NULL`).map(toStep),
  skipPrepared: (ticketId, reasonCode, now, stepIndex) => {
    execute(`UPDATE trxn_status SET status = 'skipped', reason_code = ?, updated_at = ? WHERE id IN (SELECT trxn_id FROM execution_trxn_reference WHERE execution_id = ? AND (? IS NULL OR step_index = ?)) AND status = 'prepared'`, [reasonCode, now, ticketId, stepIndex ?? null, stepIndex ?? null]);
  },
  get: (id, now) => getExecutionTicket(id, now),
  transition: (id, change) => transitionExecutionTicket(id, change),
  listSteps: (ticketId) => listTicketSteps(ticketId),
  claimForBroadcast: (input) => claimStepForBroadcast(input),
  claimStep: (input) => claimTicketStep(input),
  settleStep: (input) => settleTicketStep(input),
  releaseStep: (ticketId, stepIndex) => releaseTicketStep(ticketId, stepIndex),
};
