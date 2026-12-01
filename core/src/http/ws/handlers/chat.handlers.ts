// chat.handlers.ts
// WebSocket message types for chat. The dispatcher has already checked the envelope,
// re-verified the token and validated the payload with `schema`; identity comes from
// ctx.session, never from the payload.

import { MAX_SOURCE_BYTES } from '../../../contracts/analyze.js';
import { z } from 'zod';
import type { PromptExecution } from '../../../chat/agent-runtime.js';
import type { ChatService } from '../../../chat/chat.service.js';
import { chatTrace, restoreTraceEvent, type ChatTraceEvent } from '../../../chat/chat-trace.js';
import { assertChatOwner, renameChatSession } from '../../../chat/chat-sessions.js';
import { isTerminal } from '../../../domain/execution-ticket.js';
import type { ExecutionService } from '../../../execution/index.js';
import { hostContextOf } from './ticket.handlers.js';
import { defineHandler, type MessageHandler } from '../dispatcher.js';
import { HttpError } from '../../errors.js';
import { MAX_PROMPT_ATTACHMENTS } from '../../services/upload-store.js';

/** Arms an autopay session id for this user (see core/src/autopay/autopay.arming.ts). Throws if it is not valid. */
export interface AutopayArmer {
  arm(userId: string, sessionId: string): { sessionId: string; walletId: string; chainId: number };
}

const ChatId = z.uuid();
const traceKey = (turnId: string) => `chat-trace:${turnId}`;

export function chatHandlers(
  chat: ChatService,
  limits: { readonly maxTextChars: number },
  autopay?: AutopayArmer,
  execution?: Pick<ExecutionService, 'getTicket'>,
  /** Restores a chat's placeholders for its owner; trace events are sent as stored when absent. */
  rehydrate?: (scope: { userId: string; chatSessionId: string }) => (text: string) => string,
): MessageHandler[] {
  return [
    defineHandler({
      type: 'chat.create',
      allowed: ['user'],
      schema: z.strictObject({}),
      handle({ conn, session, messageId }) {
        const chatSessionId = chat.createChat(session.userId);
        conn.send({ type: 'chat.created', replyTo: messageId, chatSessionId });
      },
    }),

    defineHandler({
      type: 'chat.rename',
      allowed: ['user'],
      schema: z.strictObject({ chatSessionId: ChatId, title: z.string().trim().min(1).max(60) }),
      handle({ conn, session, payload, messageId }) {
        renameChatSession(payload.chatSessionId, session.userId, payload.title);
        conn.send({ type: 'chat.renamed', replyTo: messageId });
      },
    }),

    defineHandler({
      type: 'chat.list',
      allowed: ['user'],
      schema: z.strictObject({ limit: z.int().min(1).max(100).default(50) }),
      handle({ conn, session, payload, messageId }) {
        conn.send({ type: 'chat.list.result', replyTo: messageId, chats: chat.list(session.userId, payload.limit) });
      },
    }),

    defineHandler({
      type: 'chat.send',
      allowed: ['user'],
      schema: z.strictObject({
        chatSessionId: ChatId,
        // Next to the text, never inside it: the model never sees it. Only the host's autopay signer uses it.
        executionMode: z.enum(['wallet', 'autopay']).default('wallet'),
        autopaySessionId: z.string().regex(/^aps_[A-Za-z0-9_-]{43}$/).optional(),
        text: z.string().trim().max(limits.maxTextChars),
        uploadId: z.uuid().optional(),
        uploadIds: z.array(z.uuid()).min(1).max(MAX_PROMPT_ATTACHMENTS).optional(),
        // Smart Contract Mode toggle: contract tools are offered to the agent only when true.
        contractMode: z.boolean().optional(),
        // Smart Contract Mode action, and pasted contract code: next to the text, never inside it. The code goes only to
        // the compiler/scanners and the database, never to the agent or any LLM.
        contractAction: z.enum(['generate', 'analyze', 'deploy']).optional(),
        code: z.string().min(1).max(MAX_SOURCE_BYTES).optional(),
        workflowReply: z.strictObject({
          workflowId: z.uuid(),
          subtaskId: z.string().min(1).max(64),
          questionVersion: z.int().positive().safe(),
        }).optional(),
      }).refine((value) => value.text.length > 0 || value.uploadId !== undefined || value.uploadIds !== undefined,
        { message: 'A message or attachment is required' })
        .refine((value) => value.uploadId === undefined || value.uploadIds === undefined,
          { message: 'Use uploadId or uploadIds, not both' }),
      async handle({ conn, session, payload, messageId }) {
        let execution: PromptExecution | undefined;
        if (payload.executionMode === 'autopay') {
          if (!payload.autopaySessionId) throw new HttpError(400, 'AUTOPAY_SESSION_REQUIRED', 'Enable Autopay and provide its session ID for this request.');
          if (!autopay) throw new HttpError(503, 'AUTOPAY_DISABLED');
          try {
            const authorized = autopay.arm(session.userId, payload.autopaySessionId);
            if (authorized.chainId !== session.chainId) throw new HttpError(400, 'AUTOPAY_CHAIN_MISMATCH', 'Use an Autopay session for the connected network.');
            execution = { executionMode: 'autopay', autopaySessionRef: authorized.sessionId };
          } catch (error) {
            if (error instanceof HttpError) throw error;
            throw new HttpError(401, 'AUTOPAY_SESSION_INVALID');
          }
        }
        const uploadIds = payload.uploadIds?.length
          ? payload.uploadIds
          : payload.uploadId ? [payload.uploadId] : undefined;
        // Errors thrown before acceptance reach the dispatcher and go out as a plain `error`.
        await chat.send(
          session.userId,
          payload.chatSessionId,
          payload.text,
          (msg) => conn.send({ ...msg, replyTo: messageId }),
          session.address,
          session.chainId,
          uploadIds,
          execution,
          payload.workflowReply,
          payload.contractMode === true,
          payload.contractMode === true
            ? { action: payload.contractAction ?? 'generate', ...(payload.code !== undefined ? { code: payload.code } : {}) }
            : (payload.code !== undefined ? { action: 'analyze', code: payload.code } : undefined),
        );
      },
    }),

    defineHandler({
      type: 'chat.seed_review',
      allowed: ['user'],
      schema: z.strictObject({ chatSessionId: ChatId, turnId: ChatId, approved: z.boolean() }),
      handle({ conn, session, payload, messageId }) {
        chat.reviewSeedWords(session.userId, payload.chatSessionId, payload.turnId, payload.approved);
        conn.send({ type: 'chat.seed_review.result', replyTo: messageId, turnId: payload.turnId });
      },
    }),

    defineHandler({
      type: 'chat.workflow.subscribe', allowed: ['user'], schema: z.strictObject({ chatSessionId: ChatId }),
      handle({ conn, session, payload, messageId }) {
        const key = `workflow:${payload.chatSessionId}`;
        if (!conn.hasSubscription(key)) {
          if (conn.subscriptionCount('workflow:') >= 20) throw new HttpError(429, 'TOO_MANY_SUBSCRIPTIONS');
          conn.addSubscription(key, chat.subscribeWorkflow(session.userId, payload.chatSessionId, () => {
            conn.send({ type: 'chat.workflow.update', chatSessionId: payload.chatSessionId, workflow: chat.workflow(session.userId, payload.chatSessionId) });
          }));
        }
        conn.send({ type: 'chat.workflow.update', replyTo: messageId, chatSessionId: payload.chatSessionId, workflow: chat.workflow(session.userId, payload.chatSessionId) });
      },
    }),
    defineHandler({
      type: 'chat.workflow.unsubscribe', allowed: ['user'], schema: z.strictObject({ chatSessionId: ChatId }),
      handle({ conn, payload, messageId }) {
        conn.removeSubscription(`workflow:${payload.chatSessionId}`);
        conn.send({ type: 'chat.workflow.unsubscribed', replyTo: messageId, chatSessionId: payload.chatSessionId });
      },
    }),

    defineHandler({
      type: 'chat.history',
      allowed: ['user'],
      schema: z.strictObject({
        chatSessionId: ChatId,
        limit: z.int().min(1).max(50).default(20),
      }),
      handle({ conn, session, payload, messageId }) {
        const messages = chat.history(session.userId, payload.chatSessionId, payload.limit);
        conn.send({ type: 'chat.history.result', replyTo: messageId, chatSessionId: payload.chatSessionId, messages });
      },
    }),

    defineHandler({
      type: 'chat.settings.get', allowed: ['user'], schema: z.strictObject({}),
      handle({ conn, session, messageId }) {
        conn.send({ type: 'chat.settings.result', replyTo: messageId, advancedMode: chatTrace.enabled(session.userId) });
      },
    }),
    defineHandler({
      type: 'chat.settings.set', allowed: ['user'], schema: z.strictObject({ advancedMode: z.boolean() }),
      handle({ conn, session, payload, messageId }) {
        chatTrace.setEnabled(session.userId, payload.advancedMode);
        conn.send({ type: 'chat.settings.result', replyTo: messageId, advancedMode: payload.advancedMode });
      },
    }),
    defineHandler({
      type: 'chat.trace.subscribe', allowed: ['user'],
      schema: z.strictObject({ chatSessionId: ChatId, turnId: ChatId, after: z.int().min(0).default(0) }),
      handle({ conn, session, payload, messageId }) {
        assertChatOwner(payload.chatSessionId, session.userId);
        // Re-read the vault for each send, so placeholders created later in the turn are restored too.
        const shown = (event: ChatTraceEvent) => rehydrate
          ? restoreTraceEvent(event, rehydrate({ userId: session.userId, chatSessionId: payload.chatSessionId }))
          : event;
        const key = traceKey(payload.turnId);
        if (!conn.hasSubscription(key)) {
          if (conn.subscriptionCount('chat-trace:') >= 20) throw new Error('Too many open chat traces');
          let latest = payload.after;
          const stopLocal = chatTrace.subscribe(session.userId, payload.chatSessionId, payload.turnId, (event) => {
            conn.send({ type: 'chat.trace', turnId: payload.turnId, event: shown(event) });
          });
          // The orchestrator runs in the MCP process and writes to the same encrypted database.
          // Poll only while this dropdown is open; local chat events still push immediately.
          const timer = setInterval(() => {
            try {
              for (const event of chatTrace.list(session.userId, payload.chatSessionId, payload.turnId, latest)) {
                latest = event.id;
                conn.send({ type: 'chat.trace', turnId: payload.turnId, event: shown(event) });
              }
            } catch (error) { conn.logger.warn({ err: error }, 'chat trace stream unavailable'); }
          }, 300);
          timer.unref();
          conn.addSubscription(key, () => { clearInterval(timer); stopLocal(); });
        }
        const ticketId = chatTrace.ticketId(session.userId, payload.chatSessionId, payload.turnId);
        if (ticketId && execution) {
          const snapshot = execution.getTicket(ticketId, hostContextOf(session));
          if (snapshot.ok) {
            const latest = snapshot.ticket;
            if (!isTerminal(latest.status)) {
              chatTrace.watchTicket(ticketId, { userId: session.userId, sessionId: payload.chatSessionId, turnId: payload.turnId });
            }
            const output = `Steps confirmed: ${latest.executedSteps}/${latest.stepCount}${latest.reasonCode ? `; reason: ${latest.reasonCode}` : ''}`;
            const label = `Transaction ${latest.status.replaceAll('_', ' ')}`;
            const last = chatTrace.latestExecution(session.userId, payload.chatSessionId, payload.turnId);
            if (last?.label !== label || last.output !== output) {
              chatTrace.append(session.userId, payload.chatSessionId, payload.turnId, {
                kind: 'execution', label, output, ticketId,
                status: latest.status === 'succeeded' ? 'success' : isTerminal(latest.status) ? 'failed' : 'running',
              });
            }
          }
        }
        conn.send({ type: 'chat.trace.snapshot', replyTo: messageId, turnId: payload.turnId, events: chatTrace.list(session.userId, payload.chatSessionId, payload.turnId, payload.after).map(shown) });
      },
    }),
    defineHandler({
      type: 'chat.trace.unsubscribe', allowed: ['user'], schema: z.strictObject({ turnId: ChatId }),
      handle({ conn, payload, messageId }) {
        conn.removeSubscription(traceKey(payload.turnId));
        conn.send({ type: 'chat.trace.unsubscribed', replyTo: messageId, turnId: payload.turnId });
      },
    }),

    defineHandler({
      type: 'chat.cancel',
      allowed: ['user'],
      schema: z.strictObject({ chatSessionId: ChatId, turnId: z.uuid().optional() }),
      async handle({ conn, session, payload, messageId }) {
        const result = await chat.cancel(session.userId, payload.chatSessionId, payload.turnId);
        conn.send({ type: 'chat.cancelled', replyTo: messageId, chatSessionId: payload.chatSessionId, ...result });
      },
    }),
  ];
}
