import type { RequestHandler } from 'express';
import type { Auth } from '../../auth.js';

/** Applied after authenticate, on every policy write. */
export function requirePolicyUnlock(auth: Auth): RequestHandler {
  return (req, _res, next) => {
    auth.requirePolicyUnlock(req.auth!.session);
    next();
  };
}
