import { z } from 'zod';
import type { Session } from '../../../auth.js';
import { isTerminal } from '../../../domain/execution-ticket.js';
import type { ExecutionEvents, ExecutionService, TicketUpdate } from '../../../execution/index.js';
import { STATUS_BY_CODE } from '../../../execution/http/execution-http.js';
import type { HostContext } from '../../../orchestrator/index.js';
import { HttpError } from '../../errors.js';
import { defineHandler, type MessageHandler } from '../dispatcher.js';

/** Tickets one socket may follow at once. */
export const MAX_TICKET_SUBSCRIPTIONS = 10;

const TicketPayload = z.strictObject({
  ticketId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/, 'invalid ticket id'),
});
// 
const VerifyStepPayload = z.strictObject({
  ticketId: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/, 'invalid ticket id'),
  stepIndex: z.number().int().positive().safe(),
});

export interface TicketHandlerDeps {
  readonly service: Pick<ExecutionService, 'getTicket' | 'verifyStep' | 'listSubmittedSteps'>;
  readonly events: ExecutionEvents;
}

/** The signed-in user as the execution service sees them: tickets are owned by the wallet's userId. */
export function hostContextOf(session: Session): HostContext {
  return { userId: session.userId, walletId: session.address, sessionId: session.authSessionId, source: 'USER' };
}

const key = (ticketId: string) => `ticket:${ticketId}`;

/**
 * Live execution tickets over the shared WebSocket (replaces the per-ticket SSE stream):
 *
 *   → { id, type: "ticket.subscribe",   payload: { ticketId } }
 *   ← { type: "ticket.update", replyTo: id, ticketId, update }     the current state, at once
 *   ← { type: "ticket.update", ticketId, update }                  every change after that; none after a final status
 *   → { id, type: "ticket.unsubscribe", payload: { ticketId } }
 *   ← { type: "ticket.unsubscribed", replyTo: id, ticketId }
 *
 * Ownership is the execution service's: another user's ticket answers TICKET_NOT_FOUND, like a missing one.
 * Approving, reporting a step and rejecting stay HTTP POSTs (idempotent, retried by the client).
 */
export function createTicketHandlers(deps: TicketHandlerDeps): MessageHandler[] {
  const watchSubmitted = defineHandler({
    type: 'ticket.watch_submitted',
    allowed: ['user'],
    schema: z.strictObject({}),
    handle({ conn, session }) {
      if (!conn.hasSubscription('submitted-steps')) {
        conn.addSubscription('submitted-steps', deps.events.subscribeUser(session.userId, ({ ticket, steps }) => {
          conn.send({
            type: 'ticket.submitted', ticketId: ticket.id,
            steps: ticket.status === 'executing'
              ? steps.filter((step) => step.status === 'submitted').map(({ stepIndex }) => ({ ticketId: ticket.id, stepIndex }))
              : [],
          });
        }));
      }
      conn.send({ type: 'ticket.submitted', steps: deps.service.listSubmittedSteps(hostContextOf(session)) });
    },
  });
  const subscribe = defineHandler({
    type: 'ticket.subscribe',
    allowed: ['user'],
    schema: TicketPayload,
    handle({ conn, session, payload, messageId }) {
      const snapshot = deps.service.getTicket(payload.ticketId, hostContextOf(session));
      if (!snapshot.ok) throw new HttpError(STATUS_BY_CODE[snapshot.code] ?? 400, snapshot.code.toUpperCase());
      const ticketId = snapshot.ticket.id;
      if (conn.hasSubscription(key(ticketId))) {
        // Already following it: answer with the current state, keep the one subscription.
        conn.send({ type: 'ticket.update', replyTo: messageId, ticketId, update: { ticket: snapshot.ticket, steps: snapshot.steps } });
        return;
      }
      if (conn.subscriptionCount('ticket:') >= MAX_TICKET_SUBSCRIPTIONS) {
        throw new HttpError(429, 'TOO_MANY_SUBSCRIPTIONS');
      }

      let done = false;
      let unsubscribe: () => void = () => undefined;
      const send = (update: TicketUpdate, replyTo?: string) => {
        if (done) return;
        conn.send({ type: 'ticket.update', ...(replyTo === undefined ? {} : { replyTo }), ticketId, update });
        // A final status is the last word: stop following so the socket does not hold it forever.
        if (isTerminal(update.ticket.status)) conn.removeSubscription(key(ticketId));
      };
      conn.addSubscription(key(ticketId), () => {
        done = true;
        unsubscribe();
      });
      unsubscribe = deps.events.subscribe(ticketId, (update) => send(update));
      send({ ticket: snapshot.ticket, steps: snapshot.steps }, messageId);
    },
  });

  const unsubscribe = defineHandler({
    type: 'ticket.unsubscribe',
    allowed: ['user'],
    schema: TicketPayload,
    handle({ conn, payload, messageId }) {
      conn.removeSubscription(key(payload.ticketId));
      conn.send({ type: 'ticket.unsubscribed', replyTo: messageId, ticketId: payload.ticketId });
    },
  });

  // Deduplicate overlapping verification requests for the same (ticketId, stepIndex).
  const inFlightVerify = new Map<string, Promise<void>>();
  const verifyStep = defineHandler({
    type: 'ticket.verify_step',
    allowed: ['user'],
    schema: VerifyStepPayload,
    async handle({ conn, session, payload, messageId }) {
      const ctx = hostContextOf(session);
      const snapshot = deps.service.getTicket(payload.ticketId, ctx);
      if (!snapshot.ok) throw new HttpError(STATUS_BY_CODE[snapshot.code] ?? 400, snapshot.code.toUpperCase());

      const verifyKey = `${payload.ticketId}#${payload.stepIndex}`;
      let running = inFlightVerify.get(verifyKey);
      if (!running) {
        running = deps.service.verifyStep({ ticketId: payload.ticketId, stepIndex: payload.stepIndex })
          .then(() => undefined)
          .finally(() => inFlightVerify.delete(verifyKey));
        inFlightVerify.set(verifyKey, running);
      }
      await running;

      const latest = deps.service.getTicket(payload.ticketId, ctx);
      if (latest.ok) {
        conn.send({
          type: 'ticket.update',
          replyTo: messageId,
          ticketId: payload.ticketId,
          update: { ticket: latest.ticket, steps: latest.steps },
        });
      }
    },
  });

  return [subscribe, unsubscribe, verifyStep, watchSubmitted];
}
