import type { RequestHandler } from 'express';
import { z } from 'zod';
import type { TransactionHistoryRepository } from '../../repositories/transaction-history.repository.js';

/** How many transactions are returned when no limit is given, and the most that can be asked for. */
export const TRANSACTION_HISTORY_DEFAULT_LIMIT = 50;
export const TRANSACTION_HISTORY_MAX_LIMIT = 200;

/** Query-string numbers: digits only, so "12abc", "-1" or "1.5" is a 400, never silently rounded or ignored. */
const Digits = z.string().regex(/^\d{1,16}$/, 'must be a whole number').transform(Number);

/**
 * All filters are optional. A bad value (malformed session id, non-numeric timestamp, limit
 * outside 1..200) is a 400 through the shared error handler. Unknown parameters such as
 * ?userId=... are rejected too: the user id always comes from the login.
 */
const ListQuery = z
  .object({
    /** Only transactions from this chat. Same format as chat session ids elsewhere. */
    sessionId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, 'must be a chat session id').optional(),
    /** Only transactions created at exactly this time (unix milliseconds, matches created_at). */
    timestamp: Digits.optional(),
    /** At most this many transactions, newest first. */
    limit: Digits.pipe(z.number().int().min(1).max(TRANSACTION_HISTORY_MAX_LIMIT)).optional(),
  })
  .strict();

export interface TransactionHistoryControllerDeps {
  readonly transactions: TransactionHistoryRepository;
}

export function createTransactionHistoryController({ transactions }: TransactionHistoryControllerDeps) {
  /** GET / → 200 { transactions: [...] } */
  const listTransactions: RequestHandler = (req, res) => {
    const query = ListQuery.parse(req.query);
    const userId = req.auth!.session.userId; // authenticate() runs first, so this is always set

    const items = transactions.listForUser({
      userId,
      sessionId: query.sessionId,
      timestamp: query.timestamp,
      limit: query.limit ?? TRANSACTION_HISTORY_DEFAULT_LIMIT,
    });

    res.json({ transactions: items });
  };

  return { listTransactions };
}
