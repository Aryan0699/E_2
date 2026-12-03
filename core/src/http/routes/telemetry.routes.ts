import { Router } from 'express';
import type { Auth } from '../../auth.js';
import { agentTelemetry } from '../../chat/agent-telemetry.js';
import { authenticate } from '../middleware/authenticate.js';

/**
 * Owner-only, architecture-neutral turn telemetry for evaluation (mounted only when TEST_TELEMETRY=1).
 * Rows contain placeholders and redacted summaries only; never vault values.
 */
export function telemetryRoutes(auth: Auth): Router {
  const router = Router();
  router.get('/turns/:turnId', authenticate(auth, ['user']), (req, res) => {
    const after = Number(req.query['after'] ?? 0);
    res.json({ events: agentTelemetry.list(req.auth!.session.userId, String(req.params['turnId']), Number.isSafeInteger(after) && after > 0 ? after : 0) });
  });
  router.get('/sessions/:chatSessionId', authenticate(auth, ['user']), (req, res) => {
    res.json({ events: agentTelemetry.listSession(req.auth!.session.userId, String(req.params['chatSessionId'])) });
  });
  return router;
}
