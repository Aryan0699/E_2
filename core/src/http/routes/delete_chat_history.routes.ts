import { Router } from 'express';
import type { Auth } from '../../auth.js';
import {
  createDeleteChatHistoryController,
  type DeleteChatHistoryControllerDeps,
} from '../controllers/delete_chat_history.controller.js';
import { authenticate } from '../middleware/authenticate.js';

/**
 * Deleting a chat's history. Mounted at /chat/sessions.
 *
 *   DELETE /chat/sessions/:sessionId                     chat logs only
 *   DELETE /chat/sessions/:sessionId?transactions=true   chat logs and the chat's transaction records
 *
 *   → 200 { sessionId, deleted: { messages, runs, steps, transactions } }
 *
 * Needs a logged-in user. Refused with 409 while a prompt is still running in that chat
 * (stop it first). Transaction records are only removed when asked, and only the caller's.
 * Errors use the shared { code, message, requestId } shape.
 */
export function deleteChatHistoryRoutes(deps: DeleteChatHistoryControllerDeps & { readonly auth: Auth }): Router {
  const controller = createDeleteChatHistoryController(deps);
  const router = Router();

  // No body: the session id is in the path and the transactions choice in the query string.
  router.delete('/:sessionId', authenticate(deps.auth, ['user']), controller.deleteHistory);

  return router;
}
