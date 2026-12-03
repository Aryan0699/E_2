import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import type { Auth } from '../../auth.js';
import { AutopayError, type AutopayActor, type AutopayService } from '../../autopay/index.js';
import { HttpError } from '../errors.js';
import { authenticate } from '../middleware/authenticate.js';
import { validateBody } from '../middleware/validate.js';

const ChainId = z.coerce.number().int().positive().safe();
const Uint = z.string().regex(/^(0|[1-9][0-9]{0,77})$/, 'integer as a decimal string');
const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const Seconds = z.number().int().nonnegative().safe();

const PrepareSchema = z.strictObject({
  chainId: ChainId,
  expiry: Seconds,
  minInterval: Seconds,
  recipients: z.array(Address).min(1).max(50),
  tokens: z.array(z.strictObject({ token: Address, maxPerTx: Uint, periodLimit: Uint, periodDuration: Seconds })).min(1).max(20),
  depositWei: Uint,
});
const ConfirmSchema = z.strictObject({
  chainId: ChainId,
  txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/).optional(),
  vaultAddress: Address.optional(),
}).refine((v) => v.txHash !== undefined || v.vaultAddress !== undefined, { message: 'txHash or vaultAddress is required' });
const ChainSchema = z.strictObject({ chainId: ChainId });
const ReuseSchema = z.strictObject({ chainId: ChainId, vaultAddress: Address });
const PauseSchema = z.strictObject({ chainId: ChainId, paused: z.boolean() });
const SoftSchema = z.strictObject({ chainId: ChainId, policy: z.unknown() });
const TicketId = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);

const STATUS: Record<AutopayError['code'], number> = {
  chain_not_allowed: 403,
  no_rpc_for_chain: 409,
  invalid_input: 400,
  not_owner: 403,
  not_set_up: 409,
  not_pending: 409,
  vault_not_recognized: 422,
  vault_outdated: 422,
  deploy_not_found: 409,
  soft_policy_too_loose: 422,
  chain_unavailable: 502,
  not_found: 404,
};

function actorOf(req: Request): AutopayActor {
  const session = req.auth!.session;
  return { userId: session.userId, address: session.address };
}

const handle = (fn: (req: Request, res: Response) => Promise<unknown> | unknown): RequestHandler => async (req, res, next) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.set('Pragma', 'no-cache');
    res.json(await fn(req, res));
  } catch (error) {
    if (error instanceof AutopayError) {
      return next(new HttpError(STATUS[error.code], error.code.toUpperCase(), error.details?.length ? error.details.join(', ') : undefined));
    }
    next(error);
  }
};

/**
 * Autopay v2, for the signed-in user only (`user` actor: the agent's token is refused everywhere). Configuration is
 * only possible here (the Autopay page); the chat/LLM cannot reach any of it.
 *
 *   GET  /autopay?chainId=              status: vault, on-chain hard policy, local soft policy, executor gas
 *   GET  /autopay/abi                   the vault ABI (the page encodes the owner's own wallet calls)
 *   POST /autopay/prepare  {...}        new local executor + the deploy tx for the user's wallet to sign
 *   POST /autopay/reuse    {chainId, vaultAddress}  restart a vault the user owns: new local executor to set on it
 *   POST /autopay/confirm  {chainId, txHash | vaultAddress}   verified on chain → active
 *   POST /autopay/sync     {chainId}    re-read the hard policy after an on-chain update
 *   POST /autopay/soft     {chainId, policy}  0-gas local rules (must stay inside the hard policy)
 *   POST /autopay/pause    {chainId, paused}
 *   POST /autopay/forget   {chainId}    drop the local record (funds stay in the user's vault)
 *   GET  /autopay/results?chainId=&limit=, /autopay/results/:ticketId
 *   GET  /autopay/audit?chainId=&limit=  local trail;  GET /autopay/events?chainId=  on-chain trail
 */
export function autopayRoutes(deps: { readonly auth: Auth; readonly autopay?: AutopayService }): Router {
  const router = Router();
  const user = authenticate(deps.auth, ['user']);
  const service = (): AutopayService => {
    if (!deps.autopay) throw new HttpError(503, 'AUTOPAY_DISABLED', 'Autopay is disabled on this server.');
    return deps.autopay;
  };

  router.get('/', user, handle(async (req) => {
    const chainId = ChainId.parse(req.query['chainId']);
    return deps.autopay
      ? deps.autopay.status(actorOf(req), chainId)
      : { available: false, chainId, hasRpc: false, state: 'none', vault: null, hard: null, soft: null, ready: false,
        notReady: 'autopay_disabled', previousVaults: [], chainError: null };
  }));
  router.get('/abi', user, handle(() => ({ abi: service().abi() })));
  router.post('/prepare', user, validateBody(PrepareSchema), handle((req) => service().prepare(actorOf(req), req.body)));
  router.post('/reuse', user, validateBody(ReuseSchema), handle((req) => service().prepareReuse(actorOf(req), req.body.chainId, req.body.vaultAddress)));
  router.post('/confirm', user, validateBody(ConfirmSchema), handle((req) => service().confirm(actorOf(req), req.body)));
  router.post('/sync', user, validateBody(ChainSchema), handle((req) => service().sync(actorOf(req), req.body.chainId)));
  router.post('/soft', user, validateBody(SoftSchema), handle((req) => service().updateSoftPolicy(actorOf(req), req.body.chainId, req.body.policy)));
  router.post('/pause', user, validateBody(PauseSchema), handle((req) => service().setPaused(actorOf(req), req.body.chainId, req.body.paused)));
  router.post('/forget', user, validateBody(ChainSchema), handle((req) => service().forget(actorOf(req), req.body.chainId)));
  router.get('/results', user, handle((req) => ({
    results: service().results(
      actorOf(req),
      ChainId.parse(req.query['chainId']),
      z.coerce.number().int().min(1).max(50).default(20).parse(req.query['limit']),
    ),
  })));
  router.get('/results/:ticketId', user, handle((req) => service().result(actorOf(req), TicketId.parse(req.params['ticketId']))));
  router.get('/audit', user, handle((req) => ({
    audit: service().audit(actorOf(req), ChainId.parse(req.query['chainId']), z.coerce.number().int().min(1).max(200).default(50).parse(req.query['limit'])),
  })));
  router.get('/events', user, handle(async (req) => ({ events: await service().events(actorOf(req), ChainId.parse(req.query['chainId'])) })));
  return router;
}
