import { randomUUID } from 'node:crypto';
import { execute, query, queryOne, transaction } from '../db/index.js';

export interface SwapRequest {
  readonly tokenIn: string;
  readonly tokenOut: string;
  readonly amountIn: string;
  readonly slippageBps: number;
}

export interface SwapContinuationResult {
  readonly status: 'ready' | 'preparing' | 'failed';
  readonly ticketId?: string;
  readonly message?: string;
}

interface Continuation {
  input: SwapRequest;
  state: 'pending' | 'preparing' | 'ready' | 'failed';
  claimId?: string;
  claimUntil?: number;
  result?: SwapContinuationResult;
}

function read(ticketId: string): Continuation | undefined {
  const row = queryOne<{ value: string | null }>(
    "SELECT json_extract(final_json, '$.swapContinuation') AS value FROM simulation_results WHERE id = ?", [ticketId],
  );
  return row?.value ? JSON.parse(row.value) as Continuation : undefined;
}

function write(ticketId: string, value: Continuation): void {
  const result = execute(
    "UPDATE simulation_results SET final_json = json_set(final_json, '$.swapContinuation', json(?)) WHERE id = ?",
    [JSON.stringify(value), ticketId],
  );
  if (result.changes !== 1) throw new Error('Swap approval ticket is missing');
}

/** Called in the same database transaction that records the approval ticket. */
export function saveSwapContinuation(ticketId: string, input: SwapRequest): void {
  write(ticketId, { input, state: 'pending' });
}

/** A durable claim prevents duplicate proposals across tabs, retries, and MCP processes. */
export function claimSwapContinuation(ticketId: string, now = Date.now()) {
  return transaction(() => {
    const current = read(ticketId);
    if (!current) return undefined;
    if (current.state === 'ready') return { result: current.result! };
    if (current.state === 'failed') return { result: current.result ?? { status: 'failed' as const, message: 'Swap preparation failed.' } };
    if (current.state === 'preparing' && (current.claimUntil ?? 0) > now) {
      return { result: { status: 'preparing' as const } };
    }
    const claimId = randomUUID();
    write(ticketId, { input: current.input, state: 'preparing', claimId, claimUntil: now + 300_000 });
    return { input: current.input, claimId };
  });
}

/** Called inside the child ticket's recording transaction, so ticket and link commit together. */
export function finishSwapContinuation(ticketId: string, claimId: string, result: SwapContinuationResult): void {
  const current = read(ticketId);
  if (current?.claimId !== claimId || current.state !== 'preparing') throw new Error('Swap continuation claim expired');
  write(ticketId, { input: current.input, state: result.status === 'ready' ? 'ready' : 'failed', result });
}

export function failSwapContinuation(ticketId: string, claimId: string, message = 'Swap preparation failed.'): void {
  transaction(() => {
    const current = read(ticketId);
    if (current?.claimId === claimId && current.state === 'preparing') {
      write(ticketId, { input: current.input, state: 'failed', result: { status: 'failed', message } });
    }
  });
}

export function swapContinuationSummary(ticketId: string) {
  const current = read(ticketId);
  if (!current) return undefined;
  const child = current.result?.ticketId ? queryOne<{ status: string; reason: string | null }>(
    `SELECT CASE WHEN execution_status = 'awaiting_approval' AND expires_at <= ? THEN 'expired'
      ELSE execution_status END AS status, reason_code AS reason
      FROM execution_trxn_reference WHERE execution_id = ? LIMIT 1`,
    [Date.now(), current.result.ticketId],
  ) : undefined;
  return {
    state: current.state, ...current.result,
    ...(child ? { swapStatus: child.status, swapReason: child.reason } : {}),
  };
}

/** Includes confirmations missed during a restart; failed preparations remain stopped. */
export function listPendingSwapContinuations(now = Date.now()): string[] {
  return query<{ id: string }>(`
    SELECT DISTINCT r.id
      FROM simulation_results r
      JOIN execution_trxn_reference ref ON ref.execution_id = r.id
     WHERE ref.execution_status = 'succeeded'
       AND (json_extract(r.final_json, '$.swapContinuation.state') = 'pending'
         OR (json_extract(r.final_json, '$.swapContinuation.state') = 'preparing'
           AND json_extract(r.final_json, '$.swapContinuation.claimUntil') <= ?))
  `, [now]).map((row) => row.id);
}
