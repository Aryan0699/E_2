import { Router } from 'express';
import { createAuthController, LoginBody, type AuthControllerDeps } from '../controllers/auth.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { validateBody } from '../middleware/validate.js';

export function authRoutes(deps: AuthControllerDeps): Router {
  const controller = createAuthController(deps);
  const router = Router();

  router.get('/nonce', controller.nonce);
  router.post('/login', validateBody(LoginBody), controller.login);
  router.post('/logout', authenticate(deps.auth, ['user']), controller.logout);

  return router;
}
