import type { RequestHandler } from 'express';
import { z } from 'zod';
import type { Auth } from '../../auth.js';
import type { SessionSockets } from '../ws/session-sockets.js';
import { CLOSE } from '../ws/protocol.js';

const Username = z.string().trim().min(3).max(32).regex(/^[a-zA-Z0-9_.-]+$/, 'letters, digits, _ . - only');
const Password = z.string().min(8).max(256);

export const SignupBody = z.strictObject({ username: Username, password: Password });
type SignupBody = z.infer<typeof SignupBody>;

/** Password check only (no length rules), so old accounts can always log in. */
export const LoginBody = z.strictObject({ username: z.string().min(1).max(64), password: z.string().min(1).max(256) });
type LoginBody = z.infer<typeof LoginBody>;

export const WalletLoginBody = z.strictObject({
  /** From POST /auth/login; proves the password step passed. */
  loginToken: z.string().min(1).max(128),
  /** The full SIWE message the wallet signed. Address, chainId and nonce are read from it, never sent separately. */
  message: z.string().min(1).max(4096),
  signature: z.string().regex(/^0x[0-9a-fA-F]+$/, 'must be 0x-prefixed hex').max(20_000),
  accountType: z.enum(['eoa', 'simple', 'kernel']),
});
type WalletLoginBody = z.infer<typeof WalletLoginBody>;

export const ResumeLoginBody = z.strictObject({
  /** From POST /auth/login; proves the password step passed. */
  loginToken: z.string().min(1).max(128),
  address: z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x address'),
  chainId: z.number().int().positive(),
  accountType: z.enum(['eoa', 'simple', 'kernel']).default('eoa'),
});
type ResumeLoginBody = z.infer<typeof ResumeLoginBody>;

export const ResetPasswordBody = z.strictObject({
  username: Username,
  newPassword: Password,
  message: z.string().min(1).max(4096),
  signature: z.string().regex(/^0x[0-9a-fA-F]+$/, 'must be 0x-prefixed hex').max(20_000),
});
type ResetPasswordBody = z.infer<typeof ResetPasswordBody>;

export interface AuthControllerDeps {
  readonly auth: Auth;
  readonly sockets: SessionSockets;
  /** Returned with the nonce so the frontend builds the SIWE message with values the server will accept. */
  readonly siweDomain: string;
  readonly chainIds: readonly number[];
}

export function createAuthController({ auth, sockets, siweDomain, chainIds }: AuthControllerDeps) {
  /** Step 1: create the account. */
  const signup: RequestHandler = async (req, res) => {
    const { username, password } = req.body as SignupBody;
    res.status(201).json(await auth.signUp(username, password));
  };

  /** Step 2: username + password -> userId and a loginToken for the wallet step. */
  const login: RequestHandler = async (req, res) => {
    const { username, password } = req.body as LoginBody;
    const result = await auth.logIn(username, password);
    res.set('Cache-Control', 'no-store');
    res.json(result);
  };

  /** Step 3a: SIWE nonce. */
  const nonce: RequestHandler = (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ nonce: auth.createNonce(), domain: siweDomain, chainIds });
  };

  /** Step 3b: SIWE with the loginToken -> session token. */
  const walletLogin: RequestHandler = async (req, res) => {
    const { loginToken, message, signature, accountType } = req.body as WalletLoginBody;
    const token = await auth.signIn(loginToken, message, signature as `0x${string}`, accountType);
    const session = auth.authenticate(token, ['user']);
    // Tokens must never be stored by a browser or proxy cache.
    res.set('Cache-Control', 'no-store');
    res.json({
      token,
      userId: session.userId,
      expiresAt: session.expiresAt,
      address: session.address,
      chainId: session.chainId,
      accountType: session.accountType,
    });
  };

  /** Step 3b (fast path): resume a session for an already-linked wallet without a new SIWE signature. */
  const resume: RequestHandler = (req, res) => {
    const { loginToken, address, chainId, accountType } = req.body as ResumeLoginBody;
    const token = auth.resumeSession(loginToken, address as `0x${string}`, chainId, accountType);
    const session = auth.authenticate(token, ['user']);
    res.set('Cache-Control', 'no-store');
    res.json({
      token,
      userId: session.userId,
      expiresAt: session.expiresAt,
      address: session.address,
      chainId: session.chainId,
      accountType: session.accountType,
    });
  };

  /** Who am I: lets any client with a session token read its userId. */
  const me: RequestHandler = (req, res) => {
    const { session } = req.auth!;
    res.json({
      userId: session.userId,
      username: auth.username(session.userId) ?? null,
      address: session.address,
      chainId: session.chainId,
      accountType: session.accountType,
      expiresAt: session.expiresAt,
    });
  };

  const logout: RequestHandler = (req, res) => {
    const { token, session } = req.auth!;
    auth.revoke(token);
    // A revoked token must not keep a live socket open.
    sockets.closeSession(session.authSessionId, CLOSE.SESSION_ENDED, 'logged out');
    res.status(204).end();
  };

  const resetPassword: RequestHandler = async (req, res) => {
    const { username, newPassword, message, signature } = req.body as ResetPasswordBody;
    const result = await auth.resetPasswordWithSiwe(username, newPassword, message, signature as `0x${string}`);
    for (const sessionId of result.revokedSessionIds) {
      sockets.closeSession(sessionId, CLOSE.SESSION_ENDED, 'password reset');
    }
    res.set('Cache-Control', 'no-store');
    res.json({ userId: result.userId, username: result.username });
  };

  return { signup, login, nonce, walletLogin, resume, me, logout, resetPassword };
}
