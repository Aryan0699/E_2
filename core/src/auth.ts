import { randomBytes } from 'node:crypto';
import type { PublicClient } from 'viem';
import { generateSiweNonce, parseSiweMessage, verifySiweMessage } from 'viem/siwe';
import type { Source } from './repositories/vault/index.js';
import type { Address, ResolutionContext } from './reference-resolver.js';

/**
 * Wallet login (SIWE) + session tokens + the `authenticate` guard that every
 * step calls first. Sessions live in memory for now (lost on restart).
 */

export type AuthErrorCode =
  | 'NONCE_INVALID'
  | 'MESSAGE_INVALID'
  | 'CHAIN_NOT_ALLOWED'
  | 'SIGNATURE_INVALID'
  | 'TOKEN_INVALID'
  | 'TOKEN_EXPIRED'
  | 'ACTOR_NOT_ALLOWED';

export class AuthError extends Error {
  constructor(readonly code: AuthErrorCode) {
    super(code);
    this.name = 'AuthError';
  }
}

/** user = the human with the wallet; agent = the LLM acting for them (can't approve/execute). */
export type Actor = 'user' | 'agent';
export type AccountType = ResolutionContext['account']['type'];

export interface Session {
  readonly sessionId: string;
  readonly userId: string; // lowercase wallet address
  readonly address: Address;
  readonly accountType: AccountType;
  readonly chainId: number;
  readonly actor: Actor;
  readonly expiresAt: number; // ms epoch
}

export interface AuthOptions {
  readonly domain: string; // must match the SIWE message, e.g. "app.example.com"
  readonly chainIds: readonly number[];
  /** Used to verify smart-account (EIP-1271/6492) signatures; EOAs verify offline. */
  readonly client: PublicClient;
  readonly sessionTtlMs?: number;
  readonly agentTtlMs?: number;
  readonly nonceTtlMs?: number;
  readonly now?: () => number;
}

/** How often expired nonces and tokens are swept from memory. */
const SWEEP_INTERVAL_MS = 60_000;
/** Keep expired tokens this long so clients get TOKEN_EXPIRED ("log in again"), not TOKEN_INVALID. */
const EXPIRED_TOKEN_GRACE_MS = 60 * 60_000;

export class Auth {
  readonly #nonces = new Map<string, number>(); // nonce -> expiresAt
  readonly #tokens = new Map<string, Session>(); // token -> session
  readonly #opts: Required<AuthOptions>;
  #nextSweepAt = 0;

  constructor(options: AuthOptions) {
    this.#opts = {
      sessionTtlMs: 15 * 60_000,
      agentTtlMs: 10 * 60_000,
      nonceTtlMs: 5 * 60_000,
      now: Date.now,
      ...options,
    };
  }

  /** Step 1: one-time value the wallet must include in what it signs. */
  createNonce(): string {
    this.#sweep();
    const nonce = generateSiweNonce();
    this.#nonces.set(nonce, this.#opts.now() + this.#opts.nonceTtlMs);
    return nonce;
  }

  /** Step 2: verify the signed SIWE message and return a user token. */
  async signIn(message: string, signature: `0x${string}`, accountType: AccountType): Promise<string> {
    const fields = parseSiweMessage(message);
    if (!fields.address || !fields.nonce || !fields.chainId) throw new AuthError('MESSAGE_INVALID');

    // Consume the nonce before verifying so a signature can never be tried twice.
    const nonceExpiry = this.#nonces.get(fields.nonce);
    this.#nonces.delete(fields.nonce);
    if (nonceExpiry === undefined || nonceExpiry < this.#opts.now()) throw new AuthError('NONCE_INVALID');

    if (!this.#opts.chainIds.includes(fields.chainId)) throw new AuthError('CHAIN_NOT_ALLOWED');

    // Checks domain, nonce, address, expiry and the signature (EOA or smart account).
    const valid = await verifySiweMessage(this.#opts.client, {
      message,
      signature,
      domain: this.#opts.domain,
      nonce: fields.nonce,
      time: new Date(this.#opts.now()),
    }).catch(() => false);
    if (!valid) throw new AuthError('SIGNATURE_INVALID');

    const address = fields.address.toLowerCase() as Address;
    return this.#issue({
      sessionId: token(),
      userId: address,
      address,
      accountType,
      chainId: fields.chainId,
      actor: 'user',
      expiresAt: this.#opts.now() + this.#opts.sessionTtlMs,
    });
  }

  /** Step 3: a shorter-lived token for the agent, tied to the same session. */
  issueAgentToken(userToken: string): string {
    const user = this.authenticate(userToken, ['user']);
    return this.#issue({
      ...user,
      actor: 'agent',
      expiresAt: Math.min(user.expiresAt, this.#opts.now() + this.#opts.agentTtlMs),
    });
  }

  /**
   * The guard. Call before every step with the actors allowed there,
   * e.g. prepare: ['user','agent']; approve/execute: ['user'].
   */
  authenticate(token: string, allowed: readonly Actor[]): Session {
    this.#sweep();
    const session = this.#tokens.get(token);
    if (!session) throw new AuthError('TOKEN_INVALID');
    if (session.expiresAt <= this.#opts.now()) {
      this.#tokens.delete(token);
      throw new AuthError('TOKEN_EXPIRED');
    }
    if (!allowed.includes(session.actor)) throw new AuthError('ACTOR_NOT_ALLOWED');
    return session;
  }

  /**
   * Middleware: wraps a step so it only runs for a valid token from an allowed
   * actor, and receives the verified session as its first argument.
   */
  withAuth<A extends unknown[], R>(
    allowed: readonly Actor[],
    step: (session: Session, ...args: A) => R,
  ): (token: string, ...args: A) => R {
    return (token, ...args) => step(this.authenticate(token, allowed), ...args);
  }

  /**
   * Logout: kills the user token and every agent token of that session.
   * Requires the user's own token, so nobody can revoke a session they don't hold.
   */
  revoke(userToken: string): void {
    const { sessionId } = this.authenticate(userToken, ['user']);
    // Delete the session's tokens instead of remembering revoked ids, so nothing is kept forever.
    for (const [value, session] of this.#tokens) {
      if (session.sessionId === sessionId) this.#tokens.delete(value);
    }
  }

  /**
   * Drop expired nonces (never used) and expired tokens (never presented again).
   * Runs at most once per SWEEP_INTERVAL_MS on normal calls, so memory stays
   * bounded without a background timer, and tests' injected clock still applies.
   */
  #sweep(): void {
    const now = this.#opts.now();
    if (now < this.#nextSweepAt) return;
    this.#nextSweepAt = now + SWEEP_INTERVAL_MS;
    for (const [nonce, expiresAt] of this.#nonces) if (expiresAt < now) this.#nonces.delete(nonce);
    for (const [value, session] of this.#tokens) {
      if (session.expiresAt + EXPIRED_TOKEN_GRACE_MS <= now) this.#tokens.delete(value);
    }
  }

  #issue(session: Session): string {
    const value = token();
    this.#tokens.set(value, session);
    return value;
  }
}

/** Bridge to the reference resolver. `source` is the origin of the referenced data. */
export function toResolutionContext(session: Session, source: Source): ResolutionContext {
  return {
    userId: session.userId,
    sessionId: session.sessionId,
    chainId: session.chainId,
    source,
    account: { type: session.accountType, address: session.address },
  };
}

const token = () => randomBytes(32).toString('base64url');
