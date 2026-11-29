import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import type { Auth } from '../../auth.js';
import type { Logger } from '../../logger/logger.js';
import { Connection } from './connection.js';
import { Dispatcher, type MessageHandler } from './dispatcher.js';
import { CLOSE, WS_PATH } from './protocol.js';
import type { SessionSockets } from './session-sockets.js';

/** A client must send `auth` this soon after connecting, or it's dropped. */
const AUTH_TIMEOUT_MS = 5_000;
/** Ping interval; a client that misses one ping is considered dead. */
const HEARTBEAT_MS = 30_000;
/** How long shutdown waits for clients to finish the close handshake. */
const CLOSE_GRACE_MS = 3_000;

export interface WebSocketDeps {
  readonly auth: Auth;
  readonly sockets: SessionSockets;
  readonly logger: Logger;
  readonly allowedOrigins: readonly string[];
  /** Largest message accepted, in bytes. */
  readonly maxPayload: number;
  readonly handlers: readonly MessageHandler[];
}

export interface WebSocketHandle {
  /** Close every socket (code 1001) and stop accepting upgrades. */
  close(): Promise<void>;
}

/** Serves WebSockets on the same HTTP server and port as the REST API, at WS_PATH. */
export function attachWebSocket(server: Server, deps: WebSocketDeps): WebSocketHandle {
  const logger = deps.logger.child({ module: 'ws' });
  const dispatcher = new Dispatcher({ auth: deps.auth, sockets: deps.sockets, handlers: deps.handlers });
  const connections = new Set<Connection>();
  // Compression off: per-message deflate costs CPU/memory per socket and mixes secrets with attacker text (CRIME-style).
  const wss = new WebSocketServer({ noServer: true, maxPayload: deps.maxPayload, perMessageDeflate: false });

  const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', (err) => logger.debug({ err }, 'upgrade socket error'));

    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (path !== WS_PATH) return rejectUpgrade(socket, 404, 'Not Found');

    // Browsers don't apply CORS to WebSockets, so check Origin ourselves. Requests with no
    // Origin come from non-browser clients, which must still present a token to do anything.
    const origin = req.headers.origin;
    if (origin !== undefined && !deps.allowedOrigins.includes(origin)) {
      logger.warn({ origin }, 'ws upgrade rejected: origin not allowed');
      return rejectUpgrade(socket, 403, 'Forbidden');
    }

    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  };
  server.on('upgrade', onUpgrade);

  wss.on('connection', (ws: WebSocket) => {
    const conn = new Connection(ws, logger);
    connections.add(conn);
    conn.logger.debug('ws connected');

    const authTimer = setTimeout(() => {
      if (conn.session === null) conn.close(CLOSE.UNAUTHORIZED, 'auth timeout');
    }, AUTH_TIMEOUT_MS);

    ws.on('pong', () => {
      conn.isAlive = true;
    });
    ws.on('message', (data, isBinary) => {
      dispatcher.dispatch(conn, data, isBinary)
      .catch((err: unknown) => {
        conn.logger.error({ err }, 'ws dispatch crashed');
      });
    });
    ws.on('error', (err) => conn.logger.warn({ err }, 'ws error'));
    ws.on('close', (code) => {
      clearTimeout(authTimer);
      conn.dispose();
      connections.delete(conn);
      if (conn.session) deps.sockets.remove(conn.session.sessionId, ws);
      conn.logger.debug({ code }, 'ws closed');
    });
  });

  // Dead connections (laptop sleep, network drop) send no close frame; pings find them.
  const heartbeat = setInterval(() => {
    for (const conn of connections) {
      if (!conn.isAlive) {
        conn.ws.terminate();
        continue;
      }
      conn.isAlive = false;
      conn.ws.ping();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();

  return {
    async close() {
      server.off('upgrade', onUpgrade);
      clearInterval(heartbeat);
      for (const conn of connections) conn.close(CLOSE.GOING_AWAY, 'server shutting down');

      const deadline = Date.now() + CLOSE_GRACE_MS;
      while (connections.size > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      for (const conn of connections) conn.ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
}

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}
