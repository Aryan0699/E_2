import type { RequestHandler } from 'express';
import { z } from 'zod';
import { HttpError } from '../errors.js';
import type { RunRegistry } from '../services/cancel_prompt.registry.js';

/** Error codes this feature returns, in the shared { code, message, requestId } body. */
export const CANCEL_PROMPT_ERRORS = {
  /** No such run, or it belongs to another user (same answer, so run ids cannot be probed). */
  RUN_NOT_FOUND: 'RUN_NOT_FOUND',
  /** The run already completed, failed or was cancelled. */
  RUN_ALREADY_FINISHED: 'RUN_ALREADY_FINISHED',
  /** The server is shutting down; every run is being cancelled anyway. */
  SERVER_SHUTTING_DOWN: 'SERVER_SHUTTING_DOWN',
} as const;

/** Body of POST /chat/runs/:runId/stop. Optional: an empty body means "stop, no reason given". */
export const StopRunBody = z
  .strictObject({
    /** Why the user stopped it; stored with the run. Single line, at most 200 characters. */
    reason: z.string().trim().min(1).max(200).optional(),
  })
  .default({});
type StopRunBody = z.infer<typeof StopRunBody>;

/** Run ids are opaque: letters, digits, '_' and '-'. Anything else is a bad request (400). */
const RunIdParam = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, 'must be a run id');

export interface CancelPromptControllerDeps {
  readonly runs: RunRegistry;
}

export function createCancelPromptController({ runs }: CancelPromptControllerDeps) {
  /** POST /:runId/stop → 202 { runId, status: "stopping" }. Stopping twice is not an error. */
  const stop: RequestHandler = (req, res) => {
    const runId = RunIdParam.parse(req.params['runId']);
    const { reason } = req.body as StopRunBody;
    const result = runs.stop(runId, userIdOf(req), reason);

    switch (result.kind) {
      case 'stopping':
        // 202: the abort is sent, but the run winds down asynchronously (an in-flight tool must stop first).
        res.status(202).json({ runId, status: 'stopping' });
        return;
      case 'not_found':
        throw notFound();
      case 'finished':
        throw new HttpError(
          409,
          CANCEL_PROMPT_ERRORS.RUN_ALREADY_FINISHED,
          `This run has already finished (${result.finalStatus}).`,
        );
      case 'shutting_down':
        throw new HttpError(
          503,
          CANCEL_PROMPT_ERRORS.SERVER_SHUTTING_DOWN,
          'The server is shutting down; running prompts are being cancelled.',
        );
    }
  };

  /** GET /:runId → 200 with the run's current state. */
  const status: RequestHandler = (req, res) => {
    const runId = RunIdParam.parse(req.params['runId']);
    const run = runs.get(runId, userIdOf(req));
    if (!run) throw notFound();
    // The status changes from second to second; never serve it from a cache.
    res.set('Cache-Control', 'no-store');
    res.json(run);
  };

  /** GET /active → 200 { runs } with the caller's running or stopping runs (empty: hide the Stop button). */
  const active: RequestHandler = (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ runs: runs.listActive(userIdOf(req)) });
  };

  return { stop, status, active };
}

/** The logged-in user. Every route here runs authenticate() first, so req.auth is always set. */
function userIdOf(req: Parameters<RequestHandler>[0]): string {
  return req.auth!.session.userId;
}

function notFound(): HttpError {
  return new HttpError(404, CANCEL_PROMPT_ERRORS.RUN_NOT_FOUND, 'Run not found.');
}
