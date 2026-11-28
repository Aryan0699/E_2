// chat.handlers.ts
// WebSocket message types for chat. The dispatcher has already checked the envelope,
// re-verified the token and validated the payload with `schema`; identity comes from
// ctx.session, never from the payload.

import { z } from 'zod';
import type { ChatService } from '../../../chat/chat.service.js';
import { defineHandler, type MessageHandler } from '../dispatcher.js';

const ChatId = z.uuid();

export function chatHandlers(chat: ChatService, limits: { readonly maxTextChars: number }): MessageHandler[] {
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
        uploadId: z.uuid().optional(),
      }),
      async handle({ conn, session, payload, messageId }) {
        // Errors thrown before acceptance reach the dispatcher and go out as a plain `error`.
        await chat.send(
          session.userId,
          payload.chatSessionId,
          payload.text,
          (msg) => conn.send({ ...msg, replyTo: messageId }),
          session.address,
          session.chainId,
          payload.uploadId,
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
      schema: z.strictObject({ chatSessionId: ChatId, turnId: z.uuid().optional() }),
      async handle({ conn, session, payload, messageId }) {
        const result = await chat.cancel(session.userId, payload.chatSessionId, payload.turnId);
        conn.send({ type: 'chat.cancelled', replyTo: messageId, chatSessionId: payload.chatSessionId, ...result });
      },
    }),
  ];
}
