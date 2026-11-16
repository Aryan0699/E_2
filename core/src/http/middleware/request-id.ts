import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';

const HEADER = 'X-Request-Id';
// Accept the client's id only if it's short and safe to put in logs.
const SAFE_ID = /^[A-Za-z0-9._-]{1,128}$/;

/** Gives every request an id (the client's, if valid) and echoes it back, so one request can be traced through the logs. */
export function requestId(): RequestHandler {
  return (req, res, next) => {
    const incoming = req.get(HEADER);
    req.id = incoming !== undefined && SAFE_ID.test(incoming) ? incoming : randomUUID();
    res.set(HEADER, req.id);
    next();
  };
}
