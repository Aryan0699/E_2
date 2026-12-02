import type { RequestHandler } from 'express';
import { z } from 'zod';
import type { ChatHistoryRepository } from '../../repositories/chat-history.repository.js';
import { HttpError } from '../errors.js';
import type { RunRegistry } from '../services/cancel_prompt.registry.js';

/** Error codes this feature returns, in the shared { code, message, requestId } body. */
export const DELETE_CHAT_HISTORY_ERRORS = {
  /** No such chat, or it is not the caller's (same answer, so session ids cannot be probed). */
  SESSION_NOT_FOUND: 'SESSION_NOT_FOUND',
  /** A prompt is still running in this chat; stop it first (POST /chat/runs/:runId/stop). */
  SESSION_HAS_ACTIVE_RUN: 'SESSION_HAS_ACTIVE_RUN',
} as const;

/** Chat session ids are opaque: letters, digits, '_' and '-'. Anything else is a bad request (400). */
const SessionIdParam = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, 'must be a chat session id');

/**
 * ?transactions=true also deletes the chat's transaction records. Only "true" or "false"
 * are accepted, so a typo like ?transactions=yes is a 400, never a silent "no".
 */
const DeleteQuery = z
  .object({
    transactions: z.enum(['true', 'false']).optional(),
  })
  .transform((query) => ({ includeTransactions: query.transactions === 'true' }));

export interface DeleteChatHistoryControllerDeps {
  readonly history: ChatHistoryRepository;
  readonly cleanVault?: (userId: string, sessionId: string) => void;
  readonly onDeleteAttachments?: (storageKeys: readonly string[]) => Promise<void> | void;
  /** To refuse deleting a chat whose prompt is still running. */
  readonly runs: RunRegistry;
}

export function createDeleteChatHistoryController({ history, runs, cleanVault, onDeleteAttachments }: DeleteChatHistoryControllerDeps) {
  /** DELETE /:sessionId → 200 { sessionId, deleted: {...} } */
  const deleteHistory: RequestHandler = (req, res) => {
    const sessionId = SessionIdParam.parse(req.params['sessionId']);
    const { includeTransactions } = DeleteQuery.parse(req.query);
    const userId = req.auth!.session.userId; // authenticate() runs first, so this is always set

    // Deleting under a running prompt would leave it writing into rows that no longer exist.
    const running = runs.listActive(userId).find((run) => run.sessionId === sessionId);
    if (running) {
      throw new HttpError(
        409,
        DELETE_CHAT_HISTORY_ERRORS.SESSION_HAS_ACTIVE_RUN,
        `A prompt is still running in this chat (run ${running.runId}); stop it first.`,
      );
    }

    const result = history.deleteSession({ sessionId, userId, includeTransactions }, cleanVault);
    if (result.kind === 'not_found') {
      throw new HttpError(404, DELETE_CHAT_HISTORY_ERRORS.SESSION_NOT_FOUND, 'Chat not found.');
    }
    if (result.attachmentKeys?.length && onDeleteAttachments) {
      void Promise.resolve(onDeleteAttachments(result.attachmentKeys)).catch(() => undefined);
    }

    res.json({ sessionId, includeTransactions, deleted: result.deleted });
  };

  return { deleteHistory };
}
