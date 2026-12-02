import { execute, query, queryOne, transaction } from '../db/index.js';

/**
 * Deletes one chat's history, and optionally its transaction records, in a single
 * database transaction: either everything is removed or nothing is.
 *
 * Foreign keys are enforced (foreign_keys=ON), so rows are deleted children first:
 *   chat:          agent_steps → agent_messages → agent_runs → agent_sessions
 *   transactions:  execution_results → execution_ticket_steps → execution_tickets, then orchestrator_runs
 *
 * Ownership: the chat must belong to the caller (agent_sessions.user_id). A chat with no
 * recorded owner (created before migration v15) is treated as not found. Transaction rows
 * are always matched on session_id AND user_id, so one user can never remove another's.
 *
 * Assumes execution_tickets.session_id and orchestrator_runs.session_id hold the CHAT
 * session id (the one in agent_sessions.id), not the login session id.
 */

export interface DeleteChatSessionInput {
  /** The chat session id (agent_sessions.id). */
  readonly sessionId: string;
  /** The logged-in user (lowercase wallet address). */
  readonly userId: string;
  /** Also delete the chat's transaction records. */
  readonly includeTransactions: boolean;
}

/** How many rows were removed from each table. `transactions` is null when they were not asked for. */
export interface DeletedCounts {
  readonly messages: number;
  readonly runs: number;
  readonly steps: number;
  readonly transactions: {
    readonly tickets: number;
    readonly ticketSteps: number;
    readonly results: number;
    readonly orchestratorRuns: number;
  } | null;
}

export type DeleteChatSessionResult =
  | { readonly kind: 'deleted'; readonly deleted: DeletedCounts; readonly attachmentKeys?: readonly string[] }
  | { readonly kind: 'not_found' };

export interface ChatHistoryRepository {
  deleteSession(input: DeleteChatSessionInput, cleanVault?: (userId: string, sessionId: string) => void): DeleteChatSessionResult;
}

/** Tickets of this chat that belong to this user; used by the child-table deletes. */
const USER_TICKETS = 'SELECT DISTINCT execution_id FROM execution_trxn_reference WHERE session_id = @sessionId AND user_id = @userId';

export const chatHistoryRepository: ChatHistoryRepository = {
  deleteSession({ sessionId, userId, includeTransactions }, cleanVault) {
    return transaction((): DeleteChatSessionResult => {
      // Not found and "not yours" give the same answer, so session ids cannot be probed.
      const owned = queryOne<{ id: string }>(
        'SELECT id FROM agent_sessions WHERE id = ? AND user_id = ?',
        [sessionId, userId],
      );
      if (!owned) return { kind: 'not_found' };

      const p = { sessionId, userId };
      execute('DELETE FROM reference_origins WHERE session_id = @sessionId AND user_id = @userId', p);
      if (includeTransactions) execute('DELETE FROM transaction_attempts WHERE session_id = @sessionId AND user_id = @userId', p);
      else execute("UPDATE transaction_attempts SET status = 'abandoned' WHERE session_id = @sessionId AND user_id = @userId AND status <> 'published'", p);

      const attachmentKeys = query<{ storage_key: string }>(
        'SELECT storage_key FROM chat_attachments WHERE session_id = @sessionId AND user_id = @userId',
        p,
      ).map((r) => r.storage_key);
      execute(
        `INSERT OR IGNORE INTO chat_attachment_deletes (storage_key, created_at)
         SELECT storage_key, @now FROM chat_attachments WHERE session_id = @sessionId AND user_id = @userId`,
        { ...p, now: Date.now() },
      );

      // ── Chat logs, children first ──
      const steps = execute(
        'DELETE FROM agent_steps WHERE run_id IN (SELECT id FROM agent_runs WHERE session_id = @sessionId)',
        p,
      ).changes;
      const messages = execute('DELETE FROM agent_messages WHERE session_id = @sessionId', p).changes;
      const runs = execute('DELETE FROM agent_runs WHERE session_id = @sessionId', p).changes;
      execute('DELETE FROM chat_attachments WHERE session_id = @sessionId AND user_id = @userId', p);
      execute('DELETE FROM agent_sessions WHERE id = @sessionId AND user_id = @userId', p);

      // ── Transaction records, only when asked; always scoped to this user ──
      let transactions: DeletedCounts['transactions'] = null;
      if (includeTransactions) {
        const trxnRows = query<{ trxn_id: string }>(
          `SELECT trxn_id FROM execution_trxn_reference WHERE session_id = @sessionId AND user_id = @userId`,
          p,
        );
        const tickets = execute(
          'DELETE FROM execution_trxn_reference WHERE session_id = @sessionId AND user_id = @userId',
          p,
        ).changes;
        const ticketSteps = trxnRows.length > 0
          ? execute(
              `DELETE FROM trxn_status WHERE id IN (SELECT value FROM json_each(@trxnIds))`,
              { trxnIds: JSON.stringify(trxnRows.map((r) => r.trxn_id)) },
            ).changes
          : 0;
        const orchestratorRuns = execute(
          'DELETE FROM simulation_results WHERE session_id = @sessionId AND user_id = @userId',
          p,
        ).changes;
        transactions = { tickets, ticketSteps, results: 0, orchestratorRuns };
      }

      // The vault commits separately. If cleanup fails, roll back chat deletion so the user can retry.
      cleanVault?.(userId, sessionId);
      return {
        kind: 'deleted',
        deleted: { messages, runs, steps, transactions },
        ...(attachmentKeys.length > 0 ? { attachmentKeys } : {}),
      };
    });
  },
};
