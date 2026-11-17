import { Router } from 'express';
import type { Auth } from '../../auth.js';
import { AcrossWalletLimitsUpdateSchema, PolicyUpdateSchema } from '../../policy/config-loader.js';
import { createPolicyController } from '../controllers/policy.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { validateBody } from '../middleware/validate.js';
import type { PolicyService } from '../services/policy.service.js';

export function policyRoutes(deps: { readonly auth: Auth; readonly policy: PolicyService }): Router {
  const router = Router();
  const controller = createPolicyController(deps.policy);
  const user = authenticate(deps.auth, ['user']);

  router.get('/', user, controller.get);
  router.put('/', user, validateBody(PolicyUpdateSchema), controller.put);
  router.get('/across-wallets', user, controller.getAcrossWallets);
  router.put('/across-wallets', user, validateBody(AcrossWalletLimitsUpdateSchema), controller.putAcrossWallets);
  return router;
}
