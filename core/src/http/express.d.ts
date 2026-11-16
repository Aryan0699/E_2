import type { Session } from '../auth.js';

/** Fields our middleware adds to every Express request. */
declare global {
  namespace Express {
    interface Request {
      /** Set by request-id middleware on every request. */
      id: string;
      /** Set by authenticate middleware; present only on authenticated routes. */
      auth?: { readonly token: string; readonly session: Session };
    }
  }
}

export {};
