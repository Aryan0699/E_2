import { Router } from 'express';
import {
  createAuthController,
  LoginBody,
  ResetPasswordBody,
  ResumeLoginBody,
  SignupBody,
  WalletLoginBody,
  type AuthControllerDeps,
} from '../controllers/auth.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { validateBody } from '../middleware/validate.js';

/**
 * Flow: POST /signup -> POST /login (password; returns userId + loginToken)
 *       -> GET /nonce -> POST /siwe (wallet signature + loginToken; returns session token + userId)
 */
export function authRoutes(deps: AuthControllerDeps): Router {
  const controller = createAuthController(deps);
  const router = Router();

  router.post('/signup', validateBody(SignupBody), controller.signup);
  router.post('/login', validateBody(LoginBody), controller.login);
  router.get('/nonce', controller.nonce);
  router.post('/siwe', validateBody(WalletLoginBody), controller.walletLogin);
  router.post('/resume', validateBody(ResumeLoginBody), controller.resume);
  router.post('/reset-password', validateBody(ResetPasswordBody), controller.resetPassword);
  router.get('/me', authenticate(deps.auth, ['user', 'agent']), controller.me);
  router.post('/logout', authenticate(deps.auth, ['user']), controller.logout);

  return router;
}
