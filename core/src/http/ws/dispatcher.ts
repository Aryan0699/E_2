import type { RawData } from 'ws';
import type { z } from 'zod';
import { AuthError, type Actor, type Auth, type Session } from '../../auth.js';
import { toErrorResponse } from '../errors.js';
import type { Connection } from './connection.js';
import { AuthPayload, CLOSE, ClientEnvelope } from './protocol.js';
import type { SessionSockets } from './session-sockets.js';

export interface HandlerContext<P> {
  readonly conn: Connection;
  /** Freshly re-verified for this message, not the one from connect time. */
  readonly session: Session;
  readonly payload: P;
  readonly messageId: string;
}

/** One message type. Reachable only through the dispatcher, so auth and validation can't be skipped. */
export interface MessageHandler<S extends z.ZodType = z.ZodType> {
  readonly type: string;
  readonly allowed: readonly Actor[];
  readonly schema: S;
  handle(ctx: HandlerContext<z.infer<S>>): void | Promise<void>;
}

/** Keeps each handler's payload type while storing them in one list. */
export function defineHandler<S extends z.ZodType>(handler: MessageHandler<S>): MessageHandler {
  return handler as unknown as MessageHandler;
}

export interface DispatcherDeps {
  readonly auth: Auth;
  readonly sockets: SessionSockets;
  readonly handlers: readonly MessageHandler[];
}

/** Token problems end the connection; the client must log in again. */
const FATAL_AUTH_CODES = new Set(['TOKEN_INVALID', 'TOKEN_EXPIRED']);

/**
 * The WebSocket equivalent of Express middleware. Every message, in order:
 * size/rate check → JSON → envelope → (auth message | authenticated?) →
 * handler lookup → re-authenticate token → validate payload → handle.
 */
export class Dispatcher {
  readonly #auth: Auth;
  readonly #sockets: SessionSockets;
  readonly #handlers = new Map<string, MessageHandler>();

  constructor({ auth, sockets, handlers }: DispatcherDeps) {
    this.#auth = auth;
    this.#sockets = sockets;
    for (const handler of handlers) {
      if (handler.type === 'auth') throw new Error('"auth" is reserved for the dispatcher');
      if (this.#handlers.has(handler.type)) throw new Error(`duplicate handler for "${handler.type}"`);
      this.#handlers.set(handler.type, handler);
    }
  }

  async dispatch(conn: Connection, data: RawData, isBinary: boolean): Promise<void> {
    if (isBinary) {
      conn.close(CLOSE.POLICY_VIOLATION, 'binary messages are not supported');
      return;
    }
    if (!conn.allowMessage()) {
      conn.send({ type: 'error', code: 'RATE_LIMITED', message: 'Too many messages' });
      return;
    }

    let envelope: ClientEnvelope;
    try {
      envelope = ClientEnvelope.parse(JSON.parse(rawToString(data)));
    } catch {
      conn.send({ type: 'error', code: 'INVALID_MESSAGE', message: 'Expected JSON { id, type, payload }' });
      return;
    }

    try {
      if (envelope.type === 'auth') {
        this.#authenticateConnection(conn, envelope);
        return;
      }
      const token = conn.token;
      if (token === null) {
        conn.send({ type: 'error', replyTo: envelope.id, code: 'NOT_AUTHENTICATED', message: 'Send "auth" first' });
        conn.close(CLOSE.UNAUTHORIZED, 'not authenticated');
        return;
      }

      const handler = this.#handlers.get(envelope.type);
      if (!handler) {
        conn.send({ type: 'error', replyTo: envelope.id, code: 'UNKNOWN_TYPE', message: `Unknown type "${envelope.type}"` });
        return;
      }

      // Re-check on every message: catches expiry and logout even if the socket is still open.
      const session = this.#auth.authenticate(token, handler.allowed);
      const payload = handler.schema.parse(envelope.payload ?? {});
      await handler.handle({ conn, session, payload, messageId: envelope.id });
    } catch (error) {
      this.#fail(conn, envelope, error);
    }
  }

  #authenticateConnection(conn: Connection, envelope: ClientEnvelope): void {
    // One identity per connection: switching users mid-socket would mix sessions.
    if (conn.session !== null) {
      conn.send({ type: 'error', replyTo: envelope.id, code: 'ALREADY_AUTHENTICATED', message: 'Reconnect to change token' });
      return;
    }
    const { token } = AuthPayload.parse(envelope.payload);
    const session = this.#auth.authenticate(token, ['user']);
    conn.setSession(token, session);
    this.#sockets.add(session.authSessionId, conn.ws);
    conn.logger.info({ authSessionId: session.authSessionId }, 'ws authenticated');
    conn.send({
      type: 'auth.ok',
      replyTo: envelope.id,
      expiresAt: session.expiresAt,
      address: session.address,
      chainId: session.chainId,
    });
  }

  #fail(conn: Connection, envelope: ClientEnvelope, error: unknown): void {
    const { status, code, message, issues } = toErrorResponse(error);
    if (status >= 500) conn.logger.error({ err: error, type: envelope.type, messageId: envelope.id }, 'ws handler failed');
    conn.send({ type: 'error', replyTo: envelope.id, code, message, ...(issues ? { issues } : {}) });

    const fatal = error instanceof AuthError && (FATAL_AUTH_CODES.has(error.code) || envelope.type === 'auth');
    if (fatal) conn.close(CLOSE.UNAUTHORIZED, code);
  }
}

function rawToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}
