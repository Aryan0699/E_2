import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { getLogger, type Logger } from '../../logger/logger.js';
import { causeChain } from '../../mcp/utils/errors.js';
import type { HostContext } from '../../orchestrator/index.js';
import type { ExecutionErrorCode, ExecutionResponse, ExecutionService } from '../execution.service.js';

/**
 * HTTP for the user's app. Plain `node:http`, no framework: `createExecutionRequestHandler` is a `(req, res) => void`
 * that can run on its own server or be mounted in Express (the API host mounts it at /execution, before its JSON
 * body parser, which would otherwise consume the body).
 *
 *   GET  {base}/tickets/:id              the owner's full view (review screen)
 *   POST {base}/tickets/:id/approve      {"intentHash": "0x…"}
 *   POST {base}/tickets/:id/steps/:n     {"txHash": "0x…"}       → 202 at once; the chain is checked in the background
 *   POST {base}/tickets/:id/reject       {"reasonCode"?: "…"}
 *
 * Live updates are not here: they go over the API host's WebSocket (`ticket.subscribe`, src/http/ws/handlers).
 * Who is calling is decided only by `authenticate` (the host's session); a request it does not accept gets 401.
 * POST bodies must be JSON (`content-type: application/json`), which a plain HTML form cannot send cross-site.
 */
export interface ExecutionHttpOptions {
  readonly service: Pick<ExecutionService, 'getTicket' | 'claimStep' | 'authorizeWallet' | 'submitStep' | 'recoverStep' | 'reconcileAttempt' | 'releaseClaim' | 'reject'>;
  /** The caller's trusted context from the host's session (cookie, bearer token…), or undefined to refuse. */
  readonly authenticate: (request: IncomingMessage) => Promise<HostContext | undefined> | HostContext | undefined;
  /** Path prefix, e.g. "/api/execution". Default "". */
  readonly basePath?: string;
  /** Browser origins allowed to call cross-origin (CORS, with credentials). None by default. */
  readonly allowedOrigins?: readonly string[];
  /** Largest accepted request body. Default 16 KiB. */
  readonly maxBodyBytes?: number;
  /** Defaults to the shared logger; `null` disables logging. Ids, routes, statuses and codes only. */
  readonly logger?: Logger | null;
}

export interface ExecutionRequestHandler {
  (request: IncomingMessage, response: ServerResponse): void;
}

/** HTTP status for each execution error code (also used by the WebSocket ticket handlers). */
export const STATUS_BY_CODE: Readonly<Record<ExecutionErrorCode, number>> = {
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
  tx_pending: 409,
  verifier_unavailable: 503,
  conflict: 409,
  wallet_request_pending: 409,
  recipient_blocked: 403,
};

const ROUTE = /^\/tickets\/([A-Za-z0-9._:-]{1,128})(?:\/(reject|steps\/([1-9][0-9]*)(?:\/(claim|authorize|release|recover|reconcile))?))?$/;

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

export function createExecutionRequestHandler(options: ExecutionHttpOptions): ExecutionRequestHandler {
  const base = (options.basePath ?? '').replace(/\/+$/, '');
  const allowedOrigins = new Set(options.allowedOrigins ?? []);
  const maxBody = options.maxBodyBytes ?? 16 * 1024;
  const logger = options.logger === undefined ? getLogger() : options.logger;
  const log = logger?.child({ module: 'execution.http' });

  const handler = ((request: IncomingMessage, response: ServerResponse) => {
    const requestId = randomUUID();
    void handle(request, response, requestId).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      const code = error instanceof HttpError ? error.code : 'internal_error';
      if (status >= 500) {
        log?.error({ requestId, code, err: error, causes: causeChain(error) }, 'request failed');
      } else {
        log?.warn({ requestId, status, code }, 'request rejected');
      }
      if (!response.headersSent) sendJson(response, status, { ok: false, code, retryable: status >= 500, requestId });
      else response.end();
    });
  }) as ExecutionRequestHandler;

  async function handle(request: IncomingMessage, response: ServerResponse, _requestId: string): Promise<void> {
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

    const [, ticketId = '', action, step, stepAction] = match;
    const route = action === undefined
      ? 'ticket'
      : action.startsWith('steps/')
        ? (stepAction ?? 'step')
        : action;
    const method = route === 'ticket' ? 'GET' : 'POST';
    if (request.method !== method) throw new HttpError(405, 'method_not_allowed');

    const context = await options.authenticate(request);
    if (!context || typeof context.userId !== 'string' || context.userId.length === 0) {
      throw new HttpError(401, 'unauthenticated');
    }

    if (route === 'ticket') return reply(response, options.service.getTicket(ticketId, context), 200);

    if (step !== undefined && !Number.isSafeInteger(Number(step))) throw new HttpError(400, 'invalid_input');
    const body = await readJson(request);
    switch (route) {
      case 'claim':
        return reply(response, options.service.claimStep(ticketId, { stepIndex: Number(step),
          ...(typeof body['replaces'] === 'string' ? { replaces: body['replaces'] } : {}) }, context), 200);
      case 'authorize':
        return reply(response, options.service.authorizeWallet(ticketId, {
          stepIndex: Number(step), attemptId: body['attemptId'] as string,
        }, context), 200);
      case 'recover': 
        return reply(response, await options.service.recoverStep(ticketId, {
          stepIndex: Number(step), attemptId: body['attemptId'] as string, txHash: body['txHash'] as string,
        }, context), 200);
      case 'reconcile':
        return reply(response, await options.service.reconcileAttempt(ticketId, {
          stepIndex: Number(step),
          attemptId: body['attemptId'] as string,
          ...(typeof body['txHash'] === 'string' ? { txHash: body['txHash'] } : {}),
        }, context), 200);
      case 'release':
        return reply(response, options.service.releaseClaim(ticketId, {
          stepIndex: Number(step), attemptId: body['attemptId'] as string, walletRejected: body['walletRejected'] === true,
        }, context), 200);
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
          options.service.submitStep(ticketId, { stepIndex: Number(step), txHash: body['txHash'] as string,
            attemptId: body['attemptId'] as string }, context),
          202,
        );
    }
  }

  function reply(response: ServerResponse, result: ExecutionResponse, okStatus: number): void {
    if (result.ok) {
      sendJson(response, okStatus, {
        ok: true,
        ticket: result.ticket,
        steps: result.steps,
        ...(result.reconcile ? { reconcile: result.reconcile } : {}),
      });
      return;
    }
    sendJson(response, STATUS_BY_CODE[result.code] ?? 400, {
      ok: false,
      code: result.code,
      retryable: result.retryable,
      ...(result.ticket ? { ticket: result.ticket } : {}),
      ...(result.blockingClaim ? { blockingClaim: result.blockingClaim } : {}),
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

/** A standalone server for the handler (tests and tools; the app mounts the handler in the API host). */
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
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeIdleConnections();
    }),
  };
}
