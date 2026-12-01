import { Router } from 'express';
import { z } from 'zod';
import type { Auth } from '../../auth.js';
import type { TransactionVisualizationRepository } from '../../repositories/transaction-visualization.repository.js';
import { restoreTraceEvent, type ChatTraceEvent } from '../../chat/chat-trace.js';
import { HttpError } from '../errors.js';
import { authenticate } from '../middleware/authenticate.js';

const MonthQuery = z.strictObject({
  year: z.string().regex(/^\d{4}$/).transform(Number).pipe(z.number().int().min(1970).max(9999)),
  month: z.string().regex(/^(?:[1-9]|1[0-2])$/).transform(Number),
  tz: z.string().min(1).max(100).default('UTC'),
});
const TicketParams = z.strictObject({ ticketId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/) });

export function transactionVisualizationRoutes(deps: {
  readonly auth: Auth;
  readonly visualization: TransactionVisualizationRepository;
  /** Advanced-mode trace of the turn that created a ticket (chatTrace.forTicket). */
  readonly trace?: { forTicketScoped(userId: string, ticketId: string): { chatSessionId: string; events: readonly ChatTraceEvent[] } | null };
  /** Restores a chat's placeholders for its owner; events are returned as stored when absent. */
  readonly rehydrate?: (scope: { userId: string; chatSessionId: string }) => (text: string) => string;
}): Router {
  const router = Router();
  const user = authenticate(deps.auth, ['user']);

  router.get('/stats/month', user, (req, res) => {
    const { year, month, tz } = MonthQuery.parse(req.query);
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); }
    catch { throw new HttpError(400, 'INVALID_TIMEZONE', 'Use a valid IANA timezone'); }
    const session = req.auth!.session;
    res.set('Cache-Control', 'no-store');
    res.json(deps.visualization.month(session.userId, year, month, tz, session.chainId));
  });

  router.get('/:ticketId/flow', user, (req, res) => {
    const { ticketId } = TicketParams.parse(req.params);
    const result = deps.visualization.flow(req.auth!.session.userId, ticketId);
    if (!result) throw new HttpError(404, 'TRANSACTION_NOT_FOUND', 'Transaction not found');
    res.set('Cache-Control', 'no-store');
    res.json(result);
  });
  // Empty when the ticket's turn ran without advanced mode, or the ticket is not the caller's.
  router.get('/:ticketId/trace', user, (req, res) => {
    const { ticketId } = TicketParams.parse(req.params);
    res.set('Cache-Control', 'no-store');
    const userId = req.auth!.session.userId;
    const found = deps.trace?.forTicketScoped(userId, ticketId);
    const restore = found && deps.rehydrate?.({ userId, chatSessionId: found.chatSessionId });
    res.json({ events: found ? found.events.map((event) => (restore ? restoreTraceEvent(event, restore) : event)) : [] });
  });
  return router;
}
