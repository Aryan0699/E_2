import { query, transaction } from '../db/index.js';

/**
 * Read-only access to one user's transaction history.
 *
 * A "transaction" here is an execution ticket (execution_tickets): one checked request handed
 * to the user's wallet, with its on-chain steps (execution_ticket_steps: tx hash, block, status).
 *
 * Ownership: every query is matched on user_id, which the caller takes from the login, so one
 * user can never read another's rows. Filters are optional and combine with AND.
 *
 * Both reads run in one database transaction so the tickets and their steps are a consistent
 * snapshot (a step written between the two reads cannot appear for a ticket missing its status).
 */

export interface ListTransactionsInput {
  /** The logged-in user (lowercase wallet address). Always required. */
  readonly userId: string;
  /** Only this chat's transactions (execution_tickets.session_id). */
  readonly sessionId?: string | undefined;
  /** Only transactions created at exactly this time (unix milliseconds, execution_tickets.created_at). */
  readonly timestamp?: number | undefined;
  /** At most this many, newest first. The controller checks the range (1..200). */
  readonly limit: number;
}

export interface TransactionStep {
  readonly stepIndex: number;
  readonly txHash: string;
  readonly status: 'submitted' | 'confirmed' | 'reverted' | 'mismatch';
  readonly blockNumber: string | null;
  readonly nonce: number | null;
  readonly reasonCode: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface TransactionRecord {
  readonly ticketId: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly status: 'awaiting_approval' | 'approved' | 'executing' | 'succeeded' | 'failed' | 'rejected' | 'expired';
  readonly chainId: number;
  readonly account: { readonly type: string; readonly address: string };
  readonly intentHash: string;
  readonly stepCount: number;
  readonly executedSteps: number;
  readonly reasonCode: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
  /** The transactions the wallet sent, in step order. Empty until the first one is submitted. */
  readonly steps: readonly TransactionStep[];
}

export interface TransactionHistoryRepository {
  listForUser(input: ListTransactionsInput): TransactionRecord[];
}

interface TicketRow {
  id: string;
  session_id: string;
  request_id: string;
  status: TransactionRecord['status'];
  chain_id: number;
  account_type: string;
  account_address: string;
  intent_hash: string;
  step_count: number;
  executed_steps: number;
  reason_code: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
}

interface StepRow {
  ticket_id: string;
  step_index: number;
  tx_hash: string;
  status: TransactionStep['status'];
  block_number: string | null;
  nonce: number | null;
  reason_code: string | null;
  created_at: number;
  updated_at: number;
}

// A filter left as NULL matches everything, so one statement covers every combination.
// id breaks ties between tickets created in the same millisecond, so the order is stable.
const LIST_TICKETS = `
  SELECT id, session_id, request_id, status, chain_id, account_type, account_address, intent_hash,
         step_count, executed_steps, reason_code, created_at, updated_at, expires_at
    FROM execution_tickets
   WHERE user_id = @userId
     AND (@sessionId IS NULL OR session_id = @sessionId)
     AND (@timestamp IS NULL OR created_at = @timestamp)
   ORDER BY created_at DESC, id DESC
   LIMIT @limit`;

// Ticket ids are passed as one JSON array, so the statement does not change with the page size.
const LIST_STEPS = `
  SELECT ticket_id, step_index, tx_hash, status, block_number, nonce, reason_code, created_at, updated_at
    FROM execution_ticket_steps
   WHERE ticket_id IN (SELECT value FROM json_each(@ticketIds))
   ORDER BY ticket_id, step_index`;

export const transactionHistoryRepository: TransactionHistoryRepository = {
  listForUser({ userId, sessionId, timestamp, limit }) {
    return transaction((): TransactionRecord[] => {
      const tickets = query<TicketRow>(LIST_TICKETS, {
        userId,
        sessionId: sessionId ?? null,
        timestamp: timestamp ?? null,
        limit,
      });
      if (tickets.length === 0) return [];

      const steps = query<StepRow>(LIST_STEPS, { ticketIds: JSON.stringify(tickets.map((t) => t.id)) });
      const stepsByTicket = new Map<string, TransactionStep[]>();
      for (const s of steps) {
        const list = stepsByTicket.get(s.ticket_id) ?? [];
        list.push({
          stepIndex: s.step_index,
          txHash: s.tx_hash,
          status: s.status,
          blockNumber: s.block_number,
          nonce: s.nonce,
          reasonCode: s.reason_code,
          createdAt: s.created_at,
          updatedAt: s.updated_at,
        });
        stepsByTicket.set(s.ticket_id, list);
      }

      return tickets.map((t) => ({
        ticketId: t.id,
        sessionId: t.session_id,
        requestId: t.request_id,
        status: t.status,
        chainId: t.chain_id,
        account: { type: t.account_type, address: t.account_address },
        intentHash: t.intent_hash,
        stepCount: t.step_count,
        executedSteps: t.executed_steps,
        reasonCode: t.reason_code,
        createdAt: t.created_at,
        updatedAt: t.updated_at,
        expiresAt: t.expires_at,
        steps: stepsByTicket.get(t.id) ?? [],
      }));
    });
  },
};
