import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { Logger } from '../../logger/logger.js';
import { HttpError, toErrorResponse } from '../errors.js';

/** Unknown path → 404 in the same JSON shape as every other error. */
export function notFound(): RequestHandler {
  return () => {
    throw new HttpError(404, 'NOT_FOUND', 'Route not found');
  };
}

/**
 * Last middleware. Turns any thrown error into `{ code, message, requestId }`.
 * The full error (with stack) is logged for 5xx only; the client never sees it.
 */
export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (error, req, res, _next) => {
    const { status, code, message, issues } = toErrorResponse(error);
    if (status >= 500) logger.error({ err: error, requestId: req.id }, 'unhandled error');

    if (res.headersSent) {
      // Too late to send JSON; end the response so the client isn't left hanging.
      res.end();
      return;
    }
    if (status === 401) res.set('WWW-Authenticate', 'Bearer');
    res.status(status).json({ code, message, requestId: req.id, ...(issues ? { issues } : {}) });
  };
}
