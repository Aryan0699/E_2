import { Router } from 'express';
import type { Auth } from '../../auth.js';
import {
  StopRunBody,
  createCancelPromptController,
  type CancelPromptControllerDeps,
} from '../controllers/cancel_prompt.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { validateBody } from '../middleware/validate.js';

/**
 * Stopping a running agent turn ("prompt"). Mounted at /chat/runs.
 *
 *   POST /chat/runs/:runId/stop   stop a run              → 202 { runId, status: "stopping" }
 *   GET  /chat/runs/active        the caller's live runs  → 200 { runs: [...] }
 *   GET  /chat/runs/:runId        one run's status        → 200 { runId, status, ... }
 *
 * Every route needs a logged-in user; a run that is not the caller's answers 404,
 * so run ids cannot be probed. Errors use the shared { code, message, requestId } shape.
 */
export function cancelPromptRoutes(deps: CancelPromptControllerDeps & { readonly auth: Auth }): Router {
  const controller = createCancelPromptController(deps);
  const router = Router();
  const user = authenticate(deps.auth, ['user']);

  // Before '/:runId', or Express would read "active" as a run id.
  router.get('/active', user, controller.active);
  router.get('/:runId', user, controller.status);
  // Auth first, so unauthenticated clients never reach body validation.
  router.post('/:runId/stop', user, validateBody(StopRunBody), controller.stop);

  return router;
}
