import type { AddressInfo } from 'node:net';
import express, { type Router } from 'express';
import { AuthError, type Actor, type Auth, type Session } from '../../../src/auth.js';
import type { Logger } from '../../../src/logger/logger.js';
import { errorHandler, notFound } from '../../../src/http/middleware/error-handler.js';
import { requestId } from '../../../src/http/middleware/request-id.js';

export const USER_TOKEN = 'user-token';
export const AGENT_TOKEN = 'agent-token';

export const session: Session = {
  authSessionId: 'sess-1',
  userId: 'user-1',
  address: '0x1111111111111111111111111111111111111111',
  accountType: 'eoa',
  chainId: 1,
  actor: 'user',
  expiresAt: Date.now() + 3_600_000,
};

/** Fake Auth: only USER_TOKEN / AGENT_TOKEN are valid. Pass overrides for other methods a router needs. */
export function fakeAuth(overrides: Record<string, unknown> = {}): Auth {
  return {
    authenticate(token: string, allowed: readonly Actor[]): Session {
      const actor: Actor | undefined = token === USER_TOKEN ? 'user' : token === AGENT_TOKEN ? 'agent' : undefined;
      if (!actor) throw new AuthError('TOKEN_INVALID');
      if (!allowed.includes(actor)) throw new AuthError('ACTOR_NOT_ALLOWED');
      return { ...session, actor };
    },
    requirePolicyUnlock() {},
    username: () => 'alice',
    async unlockPolicy() { return Date.now() + 300_000; },
    ...overrides,
  } as unknown as Auth;
}

export const silentLogger = {
  child: () => silentLogger,
  error() {},
  warn() {},
  info() {},
  debug() {},
} as unknown as Logger;

/** Mounts one router at `path` with the same JSON parser + error handling as the real app, on a free port. */
export async function serve(path: string, router: Router) {
  const app = express();
  app.use(requestId());
  app.use(express.json({ limit: '32kb' }));
  app.use(path, router);
  app.use(notFound());
  app.use(errorHandler(silentLogger));
  const server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`;
  return {
    url: (p = '') => base + p,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export type Served = Awaited<ReturnType<typeof serve>>;

export const bearer = (token = USER_TOKEN) => ({ Authorization: `Bearer ${token}` });
export const jsonHeaders = (token = USER_TOKEN) => ({ ...bearer(token), 'Content-Type': 'application/json' });
