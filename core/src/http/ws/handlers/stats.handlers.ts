import { z } from 'zod';
import type { ExecutionEvents } from '../../../execution/execution-events.js';
import type { TransactionVisualizationRepository } from '../../../repositories/transaction-visualization.repository.js';
import { HttpError } from '../../errors.js';
import { defineHandler, type MessageHandler } from '../dispatcher.js';

const MonthPayload = z.strictObject({
  year: z.number().int().min(1970).max(9999),
  month: z.number().int().min(1).max(12),
  tz: z.string().min(1).max(100).default('UTC'),
});
const keyOf = (year: number, month: number, tz: string, chainId: number) =>
  `stats.month:${chainId}:${year}-${month}:${tz}`;

export function createStatsHandlers(deps: {
  readonly visualization: TransactionVisualizationRepository;
  readonly events: ExecutionEvents;
}): MessageHandler[] {
  return [
    defineHandler({
      type: 'stats.month.subscribe', allowed: ['user'], schema: MonthPayload,
      handle({ conn, session, payload, messageId }) {
        const { year, month, tz } = payload;
        try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); }
        catch { throw new HttpError(400, 'INVALID_TIMEZONE', 'Use a valid IANA timezone'); }
        const key = keyOf(year, month, tz, session.chainId);
        if (!conn.hasSubscription(key)) {
          if (conn.subscriptionCount('stats.month:') >= 12) throw new HttpError(429, 'TOO_MANY_SUBSCRIPTIONS');
          let last = '';
          const publish = (replyTo?: string) => {
            const stats = deps.visualization.month(session.userId, year, month, tz, session.chainId);
            const serialized = JSON.stringify(stats);
            if (serialized === last && replyTo === undefined) return;
            last = serialized;
            conn.send({ type: 'stats.month.update', ...(replyTo === undefined ? {} : { replyTo }), stats });
          };
          const stop = deps.events.subscribeUser(session.userId, () => {
            try { publish(); }
            catch (error) { conn.logger.warn({ err: error }, 'monthly stats update failed'); }
          });
          conn.addSubscription(key, stop);
          publish(messageId);
        } else {
          conn.send({ type: 'stats.month.update', replyTo: messageId,
            stats: deps.visualization.month(session.userId, year, month, tz, session.chainId) });
        }
      },
    }),
    defineHandler({
      type: 'stats.month.unsubscribe', allowed: ['user'], schema: MonthPayload,
      handle({ conn, session, payload, messageId }) {
        conn.removeSubscription(keyOf(payload.year, payload.month, payload.tz, session.chainId));
        conn.send({ type: 'stats.month.unsubscribed', replyTo: messageId,
          year: payload.year, month: payload.month, timezone: payload.tz, chainId: session.chainId });
      },
    }),
  ];
}
