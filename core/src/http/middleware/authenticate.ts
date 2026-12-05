import type { RequestHandler } from 'express';
import { AuthError, type Actor, type Auth } from '../../auth.js';
import { withRpcUser } from '../../secrets/rpc-endpoints.js';

const BEARER = /^Bearer ([A-Za-z0-9_-]+)$/;

/**
 * Lets the request through only with a valid, unexpired, unrevoked token from
 * one of `allowed` actors, and attaches the verified session as `req.auth`.
 * Every check lives in Auth.authenticate(); this only reads the header.
 */
export function authenticate(auth: Auth, allowed: readonly Actor[]): RequestHandler {
  return (req, _res, next) => {
    const match = BEARER.exec(req.get('Authorization') ?? '');
    if (!match?.[1]) throw new AuthError('TOKEN_INVALID');
    const token = match[1];
    req.auth = { token, session: auth.authenticate(token, allowed) };
    withRpcUser(req.auth.session.userId, next);
  };
}
