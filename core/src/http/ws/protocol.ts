import { z } from 'zod';
import type { ChatHistoryMessage } from '../../chat/agent-runtime.js';
import type { ChatOutbound, ChatSummary } from '../../chat/chat.service.js';
import type { TicketUpdate } from '../../execution/execution-events.js';
import type { ChatTraceEvent } from '../../chat/chat-trace.js';
import type { MonthStats } from '../../repositories/transaction-visualization.repository.js';

/** URL path the WebSocket is served on. */
export const WS_PATH = '/ws';

/**
 * Close codes the client reacts to. 4xxx are app-defined (RFC 6455 §7.4.2);
 * 4401 mirrors HTTP 401 so the client knows to log in again.
 */
export const CLOSE = {
  /** Server shutting down; client may reconnect. */
  GOING_AWAY: 1001,
  /** Binary frames or a client too slow to read what we send. */
  POLICY_VIOLATION: 1008,
  /** No auth in time, or the token is invalid/expired. Client must log in again. */
  UNAUTHORIZED: 4401,
  /** The session was logged out. Client must not reconnect with the same token. */
  SESSION_ENDED: 4410,
} as const;

/** Every client → server message. `id` lets the client match the reply or error to its message. */
export const ClientEnvelope = z.strictObject({
  id: z.string().min(1).max(64),
  type: z.string().min(1).max(64),
  payload: z.unknown().optional(),
});
export type ClientEnvelope = z.infer<typeof ClientEnvelope>;

/** First message on every connection. Sent as a message, not in the URL, because URLs end up in logs. */
export const AuthPayload = z.strictObject({
  token: z.string().min(1).max(256),
});

/** Every server → client message. Extend this union as handlers are added. */
export type ServerMessage =
  | { readonly type: 'stats.month.update'; readonly replyTo?: string; readonly stats: MonthStats }
  | { readonly type: 'stats.month.unsubscribed'; readonly replyTo: string; readonly year: number;
      readonly month: number; readonly timezone: string; readonly chainId: number }
  | {
    readonly type: 'ticket.submitted';
    readonly steps: readonly { readonly ticketId: string; readonly stepIndex: number }[];
    /** A delta replaces this ticket's submitted steps. Without a ticket id this is the full snapshot. */
    readonly ticketId?: string;
  }
  | {
    readonly type: 'auth.ok';
    readonly replyTo: string;
    readonly expiresAt: number;
    readonly address: string;
    readonly chainId: number;
  }
  | {
    /**
     * One execution ticket's full current state. The first one answers `ticket.subscribe` (`replyTo` set); every
     * later one is pushed on a change. After a final status (succeeded, failed, rejected, expired) no more follow.
     */
    readonly type: 'ticket.update';
    readonly replyTo?: string;
    readonly ticketId: string;
    readonly update: TicketUpdate;
  }
  | {
    readonly type: 'ticket.unsubscribed';
    readonly replyTo: string;
    readonly ticketId: string;
  }
  | {
    readonly type: 'error';
    /** Absent when the failing message couldn't be parsed far enough to read its id. */
    readonly replyTo?: string;
    readonly code: string;
    readonly message: string;
    readonly issues?: readonly { readonly path: string; readonly message: string }[];
  }
  | ChatServerMessage;

/**
 * Chat messages. Every one carries `replyTo` (the client's chat.* message id). A chat.send
 * produces: chat.accepted, chat.status*, optional chat.warning, then exactly one of
 * chat.answer | chat.question | chat.blocked | chat.error. Errors raised before acceptance
 * (not your chat, busy, too long, ...) arrive as a plain `error` instead.
 */
export type ChatServerMessage =
  | { readonly type: 'chat.workflow.update'; readonly replyTo?: string; readonly chatSessionId: string; readonly workflow: import('../../chat/agent-runtime.js').WorkflowUpdate | null }
  | { readonly type: 'chat.workflow.unsubscribed'; readonly replyTo: string; readonly chatSessionId: string }
  | (ChatOutbound & { readonly replyTo: string })
  | { readonly type: 'chat.seed_review.result'; readonly replyTo: string; readonly turnId: string }
  | { readonly type: 'chat.created'; readonly replyTo: string; readonly chatSessionId: string }
  | { readonly type: 'chat.renamed'; readonly replyTo: string }
  | { readonly type: 'chat.list.result'; readonly replyTo: string; readonly chats: readonly ChatSummary[] }
  | { readonly type: 'chat.history.result'; readonly replyTo: string; readonly chatSessionId: string; readonly messages: readonly ChatHistoryMessage[] }
  | { readonly type: 'chat.settings.result'; readonly replyTo: string; readonly advancedMode: boolean }
  | { readonly type: 'chat.trace.snapshot'; readonly replyTo: string; readonly turnId: string; readonly events: readonly ChatTraceEvent[] }
  | { readonly type: 'chat.trace'; readonly turnId: string; readonly event: ChatTraceEvent }
  | { readonly type: 'chat.trace.unsubscribed'; readonly replyTo: string; readonly turnId: string }
  | {
    readonly type: 'chat.cancelled';
    readonly replyTo: string;
    readonly chatSessionId: string;
    /** 'turn': a running reply was told to stop (its own chat.answer follows). 'question': a pending question was dropped. */
    readonly cancelled: 'turn' | 'question' | 'nothing';
    readonly text?: string;
  };
