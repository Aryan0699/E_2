import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { isTerminal } from '../../domain/execution-ticket.js';
import { getLogger, type Logger } from '../../logger/logger.js';
import type { HostContext } from '../../orchestrator/index.js';
import type { ExecutionEvents, TicketUpdate } from '../execution-events.js';
import type { ExecutionErrorCode, ExecutionResponse, ExecutionService } from '../execution.service.js';

/**
 * HTTP + Server-Sent Events for the user's app. Plain `node:http`, no framework: `createExecutionRequestHandler`
 * is a `(req, res) => void` that can run on its own server or be mounted in Express/Fastify.
 *
 *   GET  {base}/tickets/:id              the owner's full view (review screen)
 *   POST {base}/tickets/:id/approve      {"intentHash": "0x…"}
 *   POST {base}/tickets/:id/steps/:n     {"txHash": "0x…"}       → 202 at once; the chain is checked in the background
 *   POST {base}/tickets/:id/reject       {"reasonCode"?: "…"}
 *   GET  {base}/tickets/:id/events       SSE: `ticket` events with the full current state; first one on connect,
 *                                        then one per change; the stream ends after a final state
 *
 * Who is calling is decided only by `authenticate` (the host's session); a request it does not accept gets 401.
 * POST bodies must be JSON (`content-type: application/json`), which a plain HTML form cannot send cross-site.
 */
export interface ExecutionHttpOptions {
  readonly service: Pick<ExecutionService, 'getTicket' | 'approve' | 'submitStep' | 'reject'>;
  readonly events: ExecutionEvents;
  /** The caller's trusted context from the host's session (cookie, bearer token…), or undefined to refuse. */
  readonly authenticate: (request: IncomingMessage) => Promise<HostContext | undefined> | HostContext | undefined;
  /** Path prefix, e.g. "/api/execution". Default "". */
  readonly basePath?: string;
  /** Browser origins allowed to call cross-origin (CORS, with credentials). None by default. */
  readonly allowedOrigins?: readonly string[];
  /** SSE keep-alive comment interval. Default 15s. */
  readonly heartbeatMs?: number;
  /** Open SSE streams one user may hold at once. Default 10. */
  readonly maxStreamsPerUser?: number;
  /** Largest accepted request body. Default 16 KiB. */
  readonly maxBodyBytes?: number;
  /** Defaults to the shared logger; `null` disables logging. Ids, routes, statuses and codes only. */
  readonly logger?: Logger | null;
}

export interface ExecutionRequestHandler {
  (request: IncomingMessage, response: ServerResponse): void;
  /** Ends every open SSE stream (shutdown). */
  closeStreams(): void;
  /** Open SSE streams right now. */
  readonly openStreams: number;
}

const STATUS_BY_CODE: Readonly<Record<ExecutionErrorCode, number>> = {
  ticket_not_found: 404,
  ticket_expired: 410,
  invalid_input: 400,
  invalid_state: 409,
  intent_hash_mismatch: 409,
  step_out_of_order: 409,
  step_already_submitted: 409,
  step_pending: 409,
  tx_hash_reused: 409,
  tx_not_for_ticket: 422,
  conflict: 409,
};

const ROUTE = /^\/tickets\/([A-Za-z0-9._:-]{1,128})(?:\/(approve|reject|events|steps\/([1-9][0-9]?)))?$/;

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export function createExecutionRequestHandler(options: ExecutionHttpOptions): ExecutionRequestHandler {
  const base = (options.basePath ?? '').replace(/\/+$/, '');
  const allowedOrigins = new Set(options.allowedOrigins ?? []);
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const maxStreams = options.maxStreamsPerUser ?? 10;
  const maxBody = options.maxBodyBytes ?? 16 * 1024;
  const logger = options.logger === undefined ? getLogger() : options.logger;
  const log = logger?.child({ module: 'execution.http' });
  const streams = new Set<() => void>();
  const streamsByUser = new Map<string, number>();

  const handler = ((request: IncomingMessage, response: ServerResponse) => {
    void handle(request, response).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      const code = error instanceof HttpError ? error.code : 'internal_error';
      if (status === 500) log?.error({ errorName: error instanceof Error ? error.name : typeof error }, 'request failed');
      if (!response.headersSent) sendJson(response, status, { ok: false, code, retryable: status >= 500 });
      else response.end();
    });
  }) as ExecutionRequestHandler;

  Object.defineProperty(handler, 'openStreams', { get: () => streams.size });
  handler.closeStreams = () => {
    for (const close of [...streams]) close();
  };

  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://localhost');
    applyCors(request, response);
    if (!url.pathname.startsWith(`${base}/`)) throw new HttpError(404, 'not_found');
    const match = ROUTE.exec(url.pathname.slice(base.length));
    if (!match) throw new HttpError(404, 'not_found');
    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        'access-control-allow-methods': 'GET, POST',
        'access-control-allow-headers': 'content-type, authorization',
        'access-control-max-age': '600',
      });
      response.end();
      return;
    }

    const [, ticketId = '', action, step] = match;
    const route = action === undefined ? 'ticket' : action.startsWith('steps/') ? 'step' : action;
    const method = route === 'ticket' || route === 'events' ? 'GET' : 'POST';
    if (request.method !== method) throw new HttpError(405, 'method_not_allowed');

    const context = await options.authenticate(request);
    if (!context || typeof context.userId !== 'string' || context.userId.length === 0) {
      throw new HttpError(401, 'unauthenticated');
    }

    if (route === 'events') return openStream(request, response, ticketId, context);
    if (route === 'ticket') return reply(response, options.service.getTicket(ticketId, context), 200);

    const body = await readJson(request);
    switch (route) {
      case 'approve':
        return reply(response, options.service.approve(ticketId, { intentHash: body['intentHash'] as string }, context), 200);
      case 'reject': {
        const reasonCode = body['reasonCode'];
        return reply(
          response,
          options.service.reject(ticketId, typeof reasonCode === 'string' ? { reasonCode } : {}, context),
          200,
        );
      }
      default:
        return reply(
          response,
          options.service.submitStep(ticketId, { stepIndex: Number(step), txHash: body['txHash'] as string }, context),
          202,
        );
    }
  }

  function openStream(request: IncomingMessage, response: ServerResponse, ticketId: string, context: HostContext): void {
    const active = streamsByUser.get(context.userId) ?? 0;
    if (active >= maxStreams) throw new HttpError(429, 'too_many_streams');

    // Read the current state and subscribe with no await in between: no update can slip through the gap.
    const snapshot = options.service.getTicket(ticketId, context);
    if (!snapshot.ok) return reply(response, snapshot, 200);

    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-content-type-options': 'nosniff',
    });
    response.write('retry: 3000\n\n');

    let closed = false;
    const send = (update: TicketUpdate): void => {
      if (closed) return;
      response.write(`event: ticket\ndata: ${JSON.stringify(update)}\n\n`);
      if (isTerminal(update.ticket.status)) close();
    };
    const unsubscribe = options.events.subscribe(snapshot.ticket.id, send);
    const heartbeat = setInterval(() => response.write(': ping\n\n'), heartbeatMs);
    heartbeat.unref();
    const close = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
      streams.delete(close);
      const remaining = (streamsByUser.get(context.userId) ?? 1) - 1;
      if (remaining > 0) streamsByUser.set(context.userId, remaining);
      else streamsByUser.delete(context.userId);
      response.end();
    };
    streams.add(close);
    streamsByUser.set(context.userId, active + 1);
    request.on('close', close);
    log?.debug({ ticketId: snapshot.ticket.id, streams: streams.size }, 'event stream opened');
    send({ ticket: snapshot.ticket, steps: snapshot.steps });
  }

  function reply(response: ServerResponse, result: ExecutionResponse, okStatus: number): void {
    if (result.ok) {
      sendJson(response, okStatus, { ok: true, ticket: result.ticket, steps: result.steps });
      return;
    }
    sendJson(response, STATUS_BY_CODE[result.code] ?? 400, {
      ok: false,
      code: result.code,
      retryable: result.retryable,
      ...(result.ticket ? { ticket: result.ticket } : {}),
    });
  }

  function applyCors(request: IncomingMessage, response: ServerResponse): void {
    const origin = request.headers.origin;
    if (typeof origin !== 'string' || !allowedOrigins.has(origin)) return;
    response.setHeader('access-control-allow-origin', origin);
    response.setHeader('access-control-allow-credentials', 'true');
    response.setHeader('vary', 'Origin');
  }

  async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
    const type = request.headers['content-type'] ?? '';
    if (!/^application\/json(\s*;|$)/i.test(type)) throw new HttpError(415, 'unsupported_media_type');
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      size += (chunk as Buffer).length;
      if (size > maxBody) throw new HttpError(413, 'body_too_large');
      chunks.push(chunk as Buffer);
    }
    if (size === 0) return {};
    try {
      const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
      return value as Record<string, unknown>;
    } catch {
      throw new HttpError(400, 'invalid_input');
    }
  }

  return handler;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(text);
}

/** A standalone server for the handler. `close()` ends open streams first so shutdown does not hang. */
export function createExecutionHttpServer(options: ExecutionHttpOptions): {
  readonly server: Server;
  readonly handler: ExecutionRequestHandler;
  close(): Promise<void>;
} {
  const handler = createExecutionRequestHandler(options);
  const server = createServer(handler);
  return {
    server,
    handler,
    close: () => new Promise<void>((resolve, reject) => {
      handler.closeStreams();
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeIdleConnections();
    }),
  };
}
