// autopay.arming.ts
// The session token is the only thing that can unlock the autopay key, and the server never stores it. The user's
// browser sends it alongside a chat message (next to the text, never inside it, so the model never sees it); it is
// checked against the session's stored hash and held here, in memory, for a short window. Only tickets proposed
// inside that window may be executed. Restart, expiry, turning autopay off or a wrong token all wipe it.

import { AutopayCryptoError, parseSessionToken, sessionIdOf } from './autopay.crypto.js';
import type { AutopayRepository } from './autopay.repository.js';

interface Armed {
  readonly sessionId: string;
  readonly walletId: string;
  readonly token: Buffer;
  readonly armedAt: number;
  expiresAt: number;
}

export class AutopayArming {
  readonly #armed = new Map<string, Armed>(); // userId → armed token
  readonly #repo: AutopayRepository;
  readonly #ttlMs: number;
  readonly #now: () => number;

  constructor(deps: { repository: AutopayRepository; ttlMs: number; now?: () => number }) {
    this.#repo = deps.repository;
    this.#ttlMs = deps.ttlMs;
    this.#now = deps.now ?? Date.now;
  }

  /**
   * Checks the token belongs to a live session of this user and holds it. Throws TOKEN_INVALID otherwise (a wrong
   * token also disarms whatever was held, so guessing costs the user's autopay window).
   */
  arm(userId: string, token: string): { sessionId: string; walletId: string; chainId: number } {
    this.#sweep();
    let raw: Buffer;
    try {
      raw = parseSessionToken(token);
    } catch (error) {
      this.disarm(userId);
      throw error;
    }
    const sessionId = sessionIdOf(raw);
    const session = this.#repo.sessionById(sessionId);
    const now = this.#now();
    if (!session || session.userId !== userId || session.revokedAt !== null || session.expiresAt <= now) {
      raw.fill(0);
      this.disarm(userId);
      throw new AutopayCryptoError('TOKEN_INVALID');
    }
    const wallet = this.#repo.walletById(session.walletId);
    const live = wallet && this.#repo.liveSession(wallet.id, now);
    if (!wallet || wallet.userId !== userId || wallet.archivedAt !== null || live?.id !== sessionId) {
      raw.fill(0);
      this.disarm(userId);
      throw new AutopayCryptoError('TOKEN_INVALID');
    }
    const authorization = { sessionId, walletId: wallet.id, chainId: wallet.chainId };
    const held = this.#armed.get(userId);
    if (held && held.sessionId === sessionId) {
      raw.fill(0);
      held.expiresAt = Math.min(now + this.#ttlMs, session.expiresAt);
      return authorization;
    }
    this.disarm(userId);
    this.#armed.set(userId, {
      sessionId,
      walletId: session.walletId,
      token: raw,
      armedAt: now,
      expiresAt: Math.min(now + this.#ttlMs, session.expiresAt),
    });
    return authorization;
  }

  disarm(userId: string): void {
    const held = this.#armed.get(userId);
    if (!held) return;
    held.token.fill(0);
    this.#armed.delete(userId);
  }

  /** Disarms every user holding a token for this wallet (autopay turned off, withdraw). */
  disarmWallet(walletId: string): void {
    for (const [userId, held] of this.#armed) if (held.walletId === walletId) this.disarm(userId);
  }

  /**
   * The held token for this user's session, if still valid and the ticket was proposed after arming. Returns a COPY:
   * the caller zeroes it after use.
   */
  tokenFor(userId: string, sessionId: string, ticketCreatedAt: number): Buffer | undefined {
    this.#sweep();
    const held = this.#armed.get(userId);
    if (!held || held.sessionId !== sessionId || ticketCreatedAt < held.armedAt) return undefined;
    return Buffer.from(held.token);
  }

  #sweep(): void {
    const now = this.#now();
    for (const [userId, held] of this.#armed) if (held.expiresAt <= now) this.disarm(userId);
  }
}
