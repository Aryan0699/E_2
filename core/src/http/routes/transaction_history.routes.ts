import { Router } from 'express';
import type { Auth } from '../../auth.js';
import {
  createTransactionHistoryController,
  type TransactionHistoryControllerDeps,
} from '../controllers/transaction_history.controller.js';
import { authenticate } from '../middleware/authenticate.js';

/**
 * Reading the logged-in user's transaction history. Mounted at /chat/transactions.
 *
 *   GET /chat/transactions                                  all of the caller's transactions
 *   GET /chat/transactions?sessionId=abc                    only those from one chat
 *   GET /chat/transactions?timestamp=1731800000000          only those created at that exact time (unix ms)
 *   GET /chat/transactions?limit=20                         at most 20 (default 50, max 200)
 *
 *   → 200 { transactions: [ { ticketId, sessionId, status, ..., steps: [...] } ] }, newest first
 *
 * Needs a logged-in user. The user id always comes from the login, never from the request,
 * so one user can never read another's transactions. Filters can be combined.
 * Errors use the shared { code, message, requestId } shape.
 */
export function transactionHistoryRoutes(
  deps: TransactionHistoryControllerDeps & { readonly auth: Auth },
): Router {
  const controller = createTransactionHistoryController(deps);
  const router = Router();

  // No body: the filters are in the query string.
  router.get('/', authenticate(deps.auth, ['user']), controller.listTransactions);
  router.get('/approvals', authenticate(deps.auth, ['user']), controller.listApprovals);
  // Deletes one finished transaction's records (not placeholders). It then no longer counts toward spending limits.
  router.delete('/:ticketId', authenticate(deps.auth, ['user']), controller.deleteTransaction);

  return router;
}
