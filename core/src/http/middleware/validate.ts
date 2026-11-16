import type { RequestHandler } from 'express';
import type { z } from 'zod';

/**
 * Validates `req.body` with a zod schema and replaces it with the parsed value
 * (unknown fields stripped, types coerced), so controllers only see trusted input.
 * Throws ZodError → 400 via the error handler.
 */
export function validateBody(schema: z.ZodType): RequestHandler {
  return (req, _res, next) => {
    req.body = schema.parse(req.body);
    next();
  };
}
