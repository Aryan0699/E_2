// chat.handlers.ts
// WebSocket message types for chat. The dispatcher has already checked the envelope,
// re-verified the token and validated the payload with `schema`; identity comes from
// ctx.session, never from the payload.

import { MAX_SOURCE_BYTES } from '../../../contracts/analyze.js';
import { z } from 'zod';
import type { ChatService } from '../../../chat/chat.service.js';
import { defineHandler, type MessageHandler } from '../dispatcher.js';
import { HttpError } from '../../errors.js';

/** Arms an autopay session id for this user (see core/src/autopay/autopay.arming.ts). Throws if it is not valid. */
export interface AutopayArmer {
  arm(userId: string, sessionId: string): void;
}

const ChatId = z.uuid();

export function chatHandlers(
  chat: ChatService,
  limits: { readonly maxTextChars: number },
  autopay?: AutopayArmer,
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
        text: z.string().trim().min(1).max(limits.maxTextChars),
        // Next to the text, never inside it: the model never sees it. Only the host's autopay signer uses it.
        autopaySessionId: z.string().regex(/^aps_[A-Za-z0-9_-]{43}$/).optional(),
        // Smart Contract Mode toggle: contract tools are offered to the agent only when true.
        contractMode: z.boolean().optional(),
        // Smart Contract Mode action, and pasted contract code: next to the text, never inside it. The code goes only to
        // the compiler/scanners and the database, never to the agent or any LLM.
        contractAction: z.enum(['generate', 'analyze', 'deploy']).optional(),
        code: z.string().min(1).max(MAX_SOURCE_BYTES).optional(),
      }),
      async handle({ conn, session, payload, messageId }) {
        if (payload.autopaySessionId !== undefined) {
          if (!autopay) throw new HttpError(404, 'AUTOPAY_DISABLED');
          try {
            autopay.arm(session.userId, payload.autopaySessionId);
          } catch {
            throw new HttpError(401, 'AUTOPAY_SESSION_INVALID');
          }
        }
        // Errors thrown before acceptance reach the dispatcher and go out as a plain `error`.
        await chat.send(
          session.userId,
          payload.chatSessionId,
          payload.text,
          (msg) => conn.send({ ...msg, replyTo: messageId }),
          session.address,
          session.chainId,
          payload.contractMode === true,
          payload.contractMode === true
            ? { action: payload.contractAction ?? 'generate', ...(payload.code !== undefined ? { code: payload.code } : {}) }
            : (payload.code !== undefined ? { action: 'analyze', code: payload.code } : undefined),
        );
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
      type: 'chat.cancel',
      allowed: ['user'],
      schema: z.strictObject({ chatSessionId: ChatId }),
      async handle({ conn, session, payload, messageId }) {
        const result = await chat.cancel(session.userId, payload.chatSessionId);
        conn.send({ type: 'chat.cancelled', replyTo: messageId, chatSessionId: payload.chatSessionId, ...result });
      },
    }),
  ];
}
