import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import type { Auth } from '../../auth.js';
import { AutopayError, type AutopayActor, type AutopayService } from '../../autopay/index.js';
import { HttpError } from '../errors.js';
import { authenticate } from '../middleware/authenticate.js';
import { validateBody } from '../middleware/validate.js';

const ChainId = z.coerce.number().int().positive().safe();
const Wei = z.string().regex(/^(0|[1-9][0-9]{0,77})$/, 'wei as a decimal string');
const Passphrase = z.string().min(1).max(256);

const EnableSchema = z.strictObject({
  chainId: ChainId,
  passphrase: Passphrase,
  budgetWei: Wei,
  maxTxWei: Wei,
  durationMs: z.number().int().positive(),
});
const ChainSchema = z.strictObject({ chainId: ChainId });
const RevealSchema = z.strictObject({
  challengeId: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/),
  signature: z.string().regex(/^0x[0-9a-fA-F]{130,}$/),
  passphrase: Passphrase,
});
const WithdrawSchema = z.strictObject({
  chainId: ChainId,
  passphrase: Passphrase,
  to: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
});
const TicketId = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);

const STATUS: Record<AutopayError['code'], number> = {
  chain_not_allowed: 403,
  invalid_input: 400,
  weak_passphrase: 400,
  passphrase_invalid: 401,
  passphrase_locked: 429,
  not_enabled: 409,
  challenge_invalid: 401,
  signature_invalid: 401,
  rate_limited: 429,
  destination_not_owned: 403,
  insufficient_balance: 409,
  not_found: 404,
};

function actorOf(req: Request): AutopayActor {
  const session = req.auth!.session;
  return { userId: session.userId, authSessionId: session.authSessionId, address: session.address };
}

const handle = (fn: (req: Request, res: Response) => Promise<unknown> | unknown): RequestHandler => async (req, res, next) => {
  try {
    // Never cached: responses can carry the session id or the private key.
    res.set('Cache-Control', 'no-store');
    res.set('Pragma', 'no-cache');
    res.json(await fn(req, res));
  } catch (error) {
    if (error instanceof AutopayError) return next(new HttpError(STATUS[error.code], error.code.toUpperCase()));
    next(error);
  }
};

/**
 * Autopay, for the signed-in user only (`user` actor: the agent's token is refused everywhere).
 *
 *   GET  /autopay?chainId=                     status, the wallet address (to fund it), budget left
 *   POST /autopay/enable   {chainId, passphrase, budgetWei, maxTxWei, durationMs} → { status, sessionId } (shown once)
 *   POST /autopay/disable  {chainId}
 *   GET  /autopay/results?chainId=&limit=      what each autopay ticket attempted and how it ended
 *   GET  /autopay/results/:ticketId
 *   POST /autopay/reveal/challenge {chainId}   → message for the user's own wallet to sign
 *   POST /autopay/reveal   {challengeId, signature, passphrase} → the private key, once
 *   POST /autopay/withdraw {chainId, passphrase, to?}
 */
export function autopayRoutes(deps: { readonly auth: Auth; readonly autopay?: AutopayService }): Router {
  const router = Router();
  const user = authenticate(deps.auth, ['user']);
  const service = (): AutopayService => {
    if (!deps.autopay) throw new HttpError(503, 'AUTOPAY_DISABLED', 'Autopay is disabled on this server.');
    return deps.autopay;
  };

  router.get('/', user, handle((req) => {
    const chainId = ChainId.parse(req.query['chainId']);
    return deps.autopay ? { ...deps.autopay.status(actorOf(req), chainId), available: true } : {
      available: false, enabled: false, chainId, address: null, hasPassphrase: false,
      budgetWei: null, spentWei: null, remainingWei: null, maxTxWei: null, expiresAt: null,
    };
  }));
  router.post('/enable', user, validateBody(EnableSchema), handle((req) => service().enable(actorOf(req), req.body)));
  router.post('/disable', user, validateBody(ChainSchema), handle((req) => service().disable(actorOf(req), req.body.chainId)));
  router.get('/results', user, handle((req) => ({
    results: service().results(
      actorOf(req),
      ChainId.parse(req.query['chainId']),
      z.coerce.number().int().min(1).max(50).default(20).parse(req.query['limit']),
    ),
  })));
  router.get('/results/:ticketId', user, handle((req) => service().result(actorOf(req), TicketId.parse(req.params['ticketId']))));
  router.post('/reveal/challenge', user, validateBody(ChainSchema), handle((req) => service().revealChallenge(actorOf(req), req.body.chainId)));
  router.post('/reveal', user, validateBody(RevealSchema), handle((req) => service().reveal(actorOf(req), req.body)));
  router.post('/withdraw', user, validateBody(WithdrawSchema), handle((req) => service().withdraw(actorOf(req), req.body)));
  return router;
}
