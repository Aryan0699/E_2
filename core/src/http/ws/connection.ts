import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import type { Session } from '../../auth.js';
import type { Logger } from '../../logger/logger.js';
import { CLOSE, type ServerMessage } from './protocol.js';

/** If this much is queued unsent, the client isn't reading; drop it rather than grow memory. */
const MAX_BUFFERED_BYTES = 1024 * 1024;
const RATE_WINDOW_MS = 10_000;
const RATE_MAX_MESSAGES = 30;

/** State for one open socket. */
export class Connection {
  readonly id = randomUUID();
  readonly logger: Logger;
  /** Answered the last heartbeat ping. */
  isAlive = true;

  #token: string | null = null;
  #session: Session | null = null;
  #expiryTimer: NodeJS.Timeout | undefined;
  #windowStart = Date.now();
  #windowCount = 0;
  /** Live subscriptions on this socket (e.g. `ticket:<id>`) → how to stop each. Ended when the socket closes. */
  readonly #subscriptions = new Map<string, () => void>();

  constructor(
    readonly ws: WebSocket,
    logger: Logger,
  ) {
    this.logger = logger.child({ connId: this.id });
  }

  get token(): string | null {
    return this.#token;
  }

  get session(): Session | null {
    return this.#session;
  }

  /** Mark authenticated and close the socket the moment the session expires. */
  setSession(token: string, session: Session): void {
    this.#token = token;
    this.#session = session;
    const msLeft = Math.max(0, session.expiresAt - Date.now());
    this.#expiryTimer = setTimeout(() => this.close(CLOSE.UNAUTHORIZED, 'session expired'), msLeft);
  }

  /** Fixed-window message limit, so one client can't flood the server. */
  allowMessage(): boolean {
    const now = Date.now();
    if (now - this.#windowStart >= RATE_WINDOW_MS) {
      this.#windowStart = now;
      this.#windowCount = 0;
    }
    this.#windowCount += 1;
    return this.#windowCount <= RATE_MAX_MESSAGES;
  }

  send(message: ServerMessage): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    if (this.ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.logger.warn({ bufferedAmount: this.ws.bufferedAmount }, 'client not reading; closing');
      this.close(CLOSE.POLICY_VIOLATION, 'client too slow');
      return;
    }
    this.ws.send(JSON.stringify(message));
  }

  close(code: number, reason: string): void {
    if (this.ws.readyState === WebSocket.CLOSING || this.ws.readyState === WebSocket.CLOSED) return;
    this.ws.close(code, reason);
  }

  /** Registers a live subscription; false if one with this key already exists. */
  addSubscription(key: string, stop: () => void): boolean {
    if (this.#subscriptions.has(key)) return false;
    this.#subscriptions.set(key, stop);
    return true;
  }

  /** Stops and forgets one subscription; false if there was none. */
  removeSubscription(key: string): boolean {
    const stop = this.#subscriptions.get(key);
    if (!stop) return false;
    this.#subscriptions.delete(key);
    stop();
    return true;
  }

  hasSubscription(key: string): boolean {
    return this.#subscriptions.has(key);
  }

  /** Live subscriptions whose key starts with `prefix` (e.g. "ticket:"). */
  subscriptionCount(prefix = ''): number {
    let count = 0;
    for (const key of this.#subscriptions.keys()) if (key.startsWith(prefix)) count += 1;
    return count;
  }

  /** Release timers and subscriptions. Called once when the socket has closed. */
  dispose(): void {
    clearTimeout(this.#expiryTimer);
    for (const stop of this.#subscriptions.values()) stop();
    this.#subscriptions.clear();
  }
}
