// chat.handlers.ts
// WebSocket message types for chat. The dispatcher has already checked the envelope,
// re-verified the token and validated the payload with `schema`; identity comes from
// ctx.session, never from the payload.

import { MAX_SOURCE_BYTES } from '../../../contracts/analyze.js';
import { z } from 'zod';
import type { PromptExecution } from '../../../chat/agent-runtime.js';
import type { ChatService } from '../../../chat/chat.service.js';
import { chatTrace } from '../../../chat/chat-trace.js';
import { assertChatOwner, renameChatSession } from '../../../chat/chat-sessions.js';
import { isTerminal } from '../../../domain/execution-ticket.js';
import type { ExecutionService } from '../../../execution/index.js';
import { hostContextOf } from './ticket.handlers.js';
import { defineHandler, type MessageHandler } from '../dispatcher.js';
import { HttpError } from '../../errors.js';
import { MAX_PROMPT_ATTACHMENTS } from '../../services/upload-store.js';

/** The user's Autopay vault record for a chain (see core/src/autopay). Holds no secret; the vault is on chain. */
export interface AutopayVaultSelector {
  selectVault(userId: string, chainId: number): {
    readonly id: string; readonly status: string; readonly paused: boolean; readonly ownerAddress: string;
  } | undefined;
}

const ChatId = z.uuid();
const traceKey = (turnId: string) => `chat-trace:${turnId}`;

export function chatHandlers(
  chat: ChatService,
  limits: { readonly maxTextChars: number },
  autopay?: AutopayVaultSelector,
  execution?: Pick<ExecutionService, 'getTicket'>,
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
        // Next to the text, never inside it: the model never sees or sets it. The user's per-message Autopay option.
        executionMode: z.enum(['wallet', 'autopay']).default('wallet'),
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
          if (!autopay) throw new HttpError(503, 'AUTOPAY_DISABLED');
          const vault = autopay.selectVault(session.userId, session.chainId);
          if (!vault || vault.status !== 'active') {
            throw new HttpError(409, 'AUTOPAY_NOT_SET_UP', 'Set up Autopay for this network on the Autopay page first.');
          }
          if (vault.paused) throw new HttpError(409, 'AUTOPAY_PAUSED', 'Autopay is paused. Resume it on the Autopay page.');
          if (vault.ownerAddress !== session.address.toLowerCase()) {
            throw new HttpError(403, 'AUTOPAY_OWNER_MISMATCH', 'Connect the wallet that owns this Autopay vault.');
          }
          execution = { executionMode: 'autopay', autopaySessionRef: vault.id };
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
        const key = traceKey(payload.turnId);
        if (!conn.hasSubscription(key)) {
          if (conn.subscriptionCount('chat-trace:') >= 20) throw new Error('Too many open chat traces');
          let latest = payload.after;
          const stopLocal = chatTrace.subscribe(session.userId, payload.chatSessionId, payload.turnId, (event) => {
            conn.send({ type: 'chat.trace', turnId: payload.turnId, event });
          });
          // The orchestrator runs in the MCP process and writes to the same encrypted database.
          // Poll only while this dropdown is open; local chat events still push immediately.
          const timer = setInterval(() => {
            try {
              for (const event of chatTrace.list(session.userId, payload.chatSessionId, payload.turnId, latest)) {
                latest = event.id;
                conn.send({ type: 'chat.trace', turnId: payload.turnId, event });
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
        conn.send({ type: 'chat.trace.snapshot', replyTo: messageId, turnId: payload.turnId, events: chatTrace.list(session.userId, payload.chatSessionId, payload.turnId, payload.after) });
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
