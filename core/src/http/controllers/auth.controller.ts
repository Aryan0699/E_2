import type { RequestHandler } from 'express';
import { z } from 'zod';
import type { Auth } from '../../auth.js';
import type { SessionSockets } from '../ws/session-sockets.js';
import { CLOSE } from '../ws/protocol.js';

export const LoginBody = z.strictObject({
  /** The full SIWE message the wallet signed. Address, chainId and nonce are read from it, never sent separately. */
  message: z.string().min(1).max(4096),
  signature: z.string().regex(/^0x[0-9a-fA-F]+$/, 'must be 0x-prefixed hex').max(20_000),
  accountType: z.enum(['eoa', 'simple', 'kernel']),
});
type LoginBody = z.infer<typeof LoginBody>;

export interface AuthControllerDeps {
  readonly auth: Auth;
  readonly sockets: SessionSockets;
  /** Returned with the nonce so the frontend builds the SIWE message with values the server will accept. */
  readonly siweDomain: string;
  readonly chainIds: readonly number[];
}

export function createAuthController({ auth, sockets, siweDomain, chainIds }: AuthControllerDeps) {
  const nonce: RequestHandler = (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ nonce: auth.createNonce(), domain: siweDomain, chainIds });
  };

  const login: RequestHandler = async (req, res) => {
    const { message, signature, accountType } = req.body as LoginBody;
    const token = await auth.signIn(message, signature as `0x${string}`, accountType);
    const session = auth.authenticate(token, ['user']);
    // Tokens must never be stored by a browser or proxy cache.
    res.set('Cache-Control', 'no-store');
    res.json({
      token,
      expiresAt: session.expiresAt,
      address: session.address,
      chainId: session.chainId,
      accountType: session.accountType,
    });
  };

  const logout: RequestHandler = (req, res) => {
    const { token, session } = req.auth!;
    auth.revoke(token);
    // A revoked token must not keep a live socket open.
    sockets.closeSession(session.sessionId, CLOSE.SESSION_ENDED, 'logged out');
    res.status(204).end();
  };

  return { nonce, login, logout };
}
