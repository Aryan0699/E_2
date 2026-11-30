import { Router } from 'express';
import { z } from 'zod';
import type { Auth } from '../../auth.js';
import { AcrossWalletLimitsUpdateSchema, PolicyUpdateSchema } from '../../policy/config-loader.js';
import { createPolicyController } from '../controllers/policy.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { requirePolicyUnlock } from '../middleware/require-policy-unlock.js';
import { validateBody } from '../middleware/validate.js';
import type { PolicyService } from '../services/policy.service.js';

export function policyRoutes(deps: { readonly auth: Auth; readonly policy: PolicyService }): Router {
  const router = Router();
  const controller = createPolicyController(deps.policy);
  const user = authenticate(deps.auth, ['user']);
  const unlocked = requirePolicyUnlock(deps.auth);
  const UnlockBody = z.strictObject({ password: z.string().min(1).max(256) });

  router.get('/', user, controller.get);
  router.post('/unlock', user, validateBody(UnlockBody), async (req, res) => {
    const expiresAt = await deps.auth.unlockPolicy(req.auth!.token, (req.body as z.infer<typeof UnlockBody>).password);
    res.set('Cache-Control', 'no-store');
    res.json({ expiresAt });
  });
  router.put('/', user, unlocked, validateBody(PolicyUpdateSchema), controller.put);
  router.get('/across-wallets', user, controller.getAcrossWallets);
  router.put('/across-wallets', user, unlocked, validateBody(AcrossWalletLimitsUpdateSchema), controller.putAcrossWallets);
  return router;
}
