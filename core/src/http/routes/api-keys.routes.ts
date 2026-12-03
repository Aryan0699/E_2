import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Auth } from '../../auth.js';
import { API_KEY_KINDS, MODEL_PROVIDERS, ApiKeyError, type ApiKeyKind, type ApiKeyStore } from '../../secrets/api-keys.js';
import type { FreeTier } from '../../secrets/free-tier.js';
import { HttpError } from '../errors.js';
import { authenticate } from '../middleware/authenticate.js';
import { requirePolicyUnlock } from '../middleware/require-policy-unlock.js';
import { validateBody } from '../middleware/validate.js';

/**
 * Mounted at /settings/api-keys. The owner's own provider keys; the key itself is never returned.
 *
 *   GET    /settings/api-keys          → { keys: ApiKeyStatus[], freeTier: { dailyTokens: number | null, usedToday } }
 *   PUT    /settings/api-keys/:kind    { key, baseUrl?, model?, platform?, api? } → ApiKeyStatus
 *   DELETE /settings/api-keys/:kind    → 204                                       (needs the password unlock)
 *
 * A key is checked with one request to its provider before it is saved.
 */
const SetBody = z.strictObject({
  key: z.string().min(1).max(512),
  baseUrl: z.string().max(512).optional(),
  model: z.string().max(200).optional(),
  provider: z.string().max(64).optional(),
  api: z.enum(['responses', 'chat_completions']).optional(),
});

const STATUS: Record<ApiKeyError['code'], number> = {
  INVALID_KEY: 400,
  INVALID_BASE_URL: 400,
  KEY_REJECTED: 422,
  PROVIDER_UNREACHABLE: 502,
  DECRYPT_FAILED: 500,
  KEK_UNAVAILABLE: 503,
};

function kindOf(req: Request): ApiKeyKind {
  const kind = String(req.params['kind'] ?? '');
  if (!(API_KEY_KINDS as readonly string[]).includes(kind)) throw new HttpError(404, 'UNKNOWN_KEY_KIND', 'Unknown key type.');
  return kind as ApiKeyKind;
}

const handle = (fn: (req: Request, res: Response) => Promise<void> | void) =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      res.set('Cache-Control', 'no-store');
      await fn(req, res);
    } catch (error) {
      if (error instanceof ApiKeyError) next(new HttpError(STATUS[error.code], error.code, error.message));
      // The master key lives in the OS credential store; without it nothing can be sealed or opened.
      else if ((error as Error | undefined)?.name === 'AutopayCryptoError') {
        next(new HttpError(503, 'KEK_UNAVAILABLE', 'The server cannot reach its credential store, so keys cannot be saved right now.'));
      } else next(error);
    }
  };

export function apiKeyRoutes(deps: { readonly auth: Auth; readonly apiKeys: ApiKeyStore; readonly freeTier?: FreeTier }): Router {
  const router = Router();
  const user = authenticate(deps.auth, ['user']);
  const unlocked = requirePolicyUnlock(deps.auth);

  router.get('/', user, handle((req, res) => {
    const userId = req.auth!.session.userId;
    const freeTier = deps.freeTier ? { dailyTokens: deps.freeTier.dailyTokens, usedToday: deps.freeTier.usedToday(userId) } : { dailyTokens: null, usedToday: 0 };
    res.json({ keys: deps.apiKeys.status(userId), freeTier, providers: MODEL_PROVIDERS });
  }));
  router.put('/:kind', user, unlocked, validateBody(SetBody), handle(async (req, res) => {
    const body = req.body as z.infer<typeof SetBody>;
    res.json(await deps.apiKeys.set(req.auth!.session.userId, kindOf(req), body));
  }));
  router.delete('/:kind', user, unlocked, handle((req, res) => {
    deps.apiKeys.remove(req.auth!.session.userId, kindOf(req));
    res.status(204).end();
  }));
  return router;
}
