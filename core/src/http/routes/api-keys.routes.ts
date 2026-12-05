import { ragIndexClientFromEnv, type RagIndexClient } from '../../contracts/rag.js';
import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Auth } from '../../auth.js';
import { API_KEY_KINDS, MODEL_PROVIDERS, ApiKeyError, type ApiKeyKind, type ApiKeyStore } from '../../secrets/api-keys.js';
import type { FreeTier } from '../../secrets/free-tier.js';
import { HttpError } from '../errors.js';
import { authenticate } from '../middleware/authenticate.js';
import { requirePolicyUnlock } from '../middleware/require-policy-unlock.js';
import { validateBody } from '../middleware/validate.js';
import { normaliseRpcUrl, rpcConfigured, saveRpcUrl, removeRpcUrl } from '../../secrets/rpc-endpoints.js';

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

export function apiKeyRoutes(deps: {
  readonly auth: Auth; readonly apiKeys: ApiKeyStore; readonly freeTier?: FreeTier;
  /** The contract service's retrieval index; built in the user's own Pinecone account when they save that key. */
  readonly ragIndex?: RagIndexClient | null;
  readonly chainIds?: readonly number[];
}): Router {
  const ragIndex = deps.ragIndex === undefined ? ragIndexClientFromEnv() : deps.ragIndex;
  const router = Router();
  const user = authenticate(deps.auth, ['user']);
  const unlocked = requirePolicyUnlock(deps.auth);

  const rpcChain = (req: Request) => {
    const chainId = Number(req.params['chainId']);
    if (!Number.isSafeInteger(chainId) || chainId <= 0 || !deps.chainIds?.includes(chainId)) {
      throw new HttpError(400, 'INVALID_CHAIN', 'Choose a network supported by this app.');
    }
    return chainId;
  };
  router.get('/rpc/:chainId', user, handle((req, res) => {
    const chainId = rpcChain(req);
    res.json({ chainId, configured: rpcConfigured(req.auth!.session.userId, chainId) });
  }));
  router.put('/rpc/:chainId', user, unlocked,
    validateBody(z.strictObject({ url: z.string().min(1).max(2048) })), handle(async (req, res) => {
      const chainId = rpcChain(req);
      const url = normaliseRpcUrl(req.body.url);
      try {
        const response = await fetch(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) });
        const result = await response.json() as { result?: string; error?: unknown };
        if (!response.ok || result.error || !/^0x[0-9a-f]+$/i.test(result.result ?? '') || Number(BigInt(result.result!)) !== chainId) {
          throw new Error('wrong chain or invalid RPC response');
        }
      } catch {
        throw new HttpError(422, 'RPC_CHECK_FAILED', 'Could not verify this RPC endpoint on the selected network.');
      }
      saveRpcUrl(req.auth!.session.userId, chainId, url);
      res.json({ chainId, configured: true });
    }));
  router.delete('/rpc/:chainId', user, unlocked, handle((req, res) => {
    removeRpcUrl(req.auth!.session.userId, rpcChain(req));
    res.status(204).end();
  }));

  router.get('/', user, handle((req, res) => {
    const userId = req.auth!.session.userId;
    const freeTier = deps.freeTier ? { dailyTokens: deps.freeTier.dailyTokens, usedToday: deps.freeTier.usedToday(userId) } : { dailyTokens: null, usedToday: 0 };
    res.json({ keys: deps.apiKeys.status(userId), freeTier, providers: MODEL_PROVIDERS });
  }));
  router.put('/:kind', user, unlocked, validateBody(SetBody), handle(async (req, res) => {
    const body = req.body as z.infer<typeof SetBody>;
    const kind = kindOf(req);
    const userId = req.auth!.session.userId;
    const status = await deps.apiKeys.set(userId, kind, body);
    // A new Pinecone key: (re)build the retrieval index in that account. Runs on the service in the background;
    // the page polls GET /pinecone/index. A failure here never fails saving the key.
    if (kind === 'pinecone' && ragIndex) {
      try { await ragIndex.build(deps.apiKeys.reveal(userId, 'pinecone') ?? ''); } catch { /* status shows it */ }
    }
    res.json(status);
  }));
  router.get('/pinecone/index', user, handle(async (req, res) => {
    if (!ragIndex) { res.json({ available: false }); return; }
    let key: string | null = null;
    try { key = deps.apiKeys.reveal(req.auth!.session.userId, 'pinecone'); } catch { key = null; }
    try { res.json({ available: true, configured: !!key, ...(await ragIndex.status(key ?? undefined)) }); }
    catch { res.json({ available: false, configured: !!key }); }
  }));
  router.post('/pinecone/index', user, handle(async (req, res) => {
    const key = deps.apiKeys.reveal(req.auth!.session.userId, 'pinecone');
    if (!key) throw new HttpError(409, 'PINECONE_KEY_MISSING', 'Add a Pinecone key first.');
    if (!ragIndex) throw new HttpError(503, 'RAG_UNAVAILABLE', 'The contract service is not running.');
    res.status(202).json(await ragIndex.build(key));
  }));
  router.delete('/:kind', user, unlocked, handle((req, res) => {
    deps.apiKeys.remove(req.auth!.session.userId, kindOf(req));
    res.status(204).end();
  }));
  return router;
}
