import type { RequestHandler } from 'express';
import type { Logger } from '../../logger/logger.js';

/**
 * One log line per request when it finishes. Logs the path only: query
 * strings and bodies can carry tokens or prompt text and must not reach logs.
 */
export function requestLogger(logger: Logger): RequestHandler {
  return (req, res, next) => {
    const started = performance.now();
    res.on('finish', () => {
      const status = res.statusCode;
      const entry = {
        requestId: req.id,
        method: req.method,
        path: req.path,
        status,
        durationMs: Math.round(performance.now() - started),
      };
      if (status >= 500) logger.error(entry, 'request failed');
      else if (status >= 400) logger.warn(entry, 'request rejected');
      else logger.info(entry, 'request completed');
    });
    next();
  };
}
