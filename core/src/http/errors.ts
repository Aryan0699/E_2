import { ZodError } from 'zod';
import { AuthError, type AuthErrorCode } from '../auth.js';
import { FirewallError } from '../firewall/errors.js';
import { RunAlreadyActiveError } from './services/cancel_prompt.registry.js';

/** An error a route throws on purpose, with the status and code the client should see. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
    this.name = 'HttpError';
  }
}

export interface ErrorResponse {
  readonly status: number;
  readonly code: string;
  readonly message: string;
  readonly issues?: readonly { readonly path: string; readonly message: string }[];
}

const AUTH_STATUS: Record<AuthErrorCode, number> = {
  MESSAGE_INVALID: 400,
  NONCE_INVALID: 401,
  SIGNATURE_INVALID: 401,
  TOKEN_INVALID: 401,
  TOKEN_EXPIRED: 401,
  CHAIN_NOT_ALLOWED: 403,
  ACTOR_NOT_ALLOWED: 403,
  CREDENTIALS_INVALID: 401,
  USERNAME_TAKEN: 409,
  ACCOUNT_LOCKED: 429,
  POLICY_PASSWORD_REQUIRED: 423,
  WALLET_TAKEN: 409,
  WALLET_NOT_LINKED: 403,
};

/**
 * The single mapping from thrown errors to what the client sees, shared by the
 * REST error handler and the WebSocket dispatcher. Unknown errors become a
 * generic 500 so internals (stack traces, SQL, file paths) never leave the server.
 */
export function toErrorResponse(error: unknown): ErrorResponse {
  if (error instanceof HttpError) {
    return { status: error.status, code: error.code, message: error.message };
  }
  if (error instanceof AuthError) {
    return { status: AUTH_STATUS[error.code], code: error.code, message: error.code };
  }
  if (error instanceof RunAlreadyActiveError) {
    return { status: 409, code: 'CHAT_BUSY', message: 'This chat is still answering your previous message' };
  }
  // Worker down, timed out, crashed or not started: the check could not run, so the prompt
  // is refused (fail closed). The specific code stays in the server log.
  if (error instanceof FirewallError) {
    return { status: 503, code: 'FIREWALL_UNAVAILABLE', message: 'Input check is unavailable; try again shortly' };
  }
  if (error instanceof ZodError) {
    return {
      status: 400,
      code: 'VALIDATION_FAILED',
      message: 'Request is invalid',
      issues: error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
    };
  }
  // The agent's model-key errors (agents/openai-sdk runner-pool ModelKeyError): a user action, not a server fault.
  // Matched by name + code so core does not import the agent package.
  const keyError = error as { name?: unknown; code?: unknown } | null;
  if (keyError?.name === 'ModelKeyError' && (keyError.code === 'MODEL_KEY_MISSING' || keyError.code === 'MODEL_KEY_REJECTED')) {
    return {
      status: keyError.code === 'MODEL_KEY_MISSING' ? 412 : 401, code: keyError.code,
      message: keyError.code === 'MODEL_KEY_MISSING'
        ? 'No model key is set up yet. Add your OpenAI (or compatible) key in Settings → API keys, then send your message again.'
        : 'Your model key was rejected by the provider. Update it in Settings → API keys.',
    };
  }
  // body-parser errors (bad JSON, body too large) carry a safe status and `expose: true`.
  if (isExposedHttpError(error)) {
    return { status: error.status, code: error.type ?? 'BAD_REQUEST', message: error.message };
  }
  return { status: 500, code: 'INTERNAL_ERROR', message: 'Internal server error' };
}

function isExposedHttpError(
  error: unknown,
): error is { status: number; type?: string; message: string; expose: true } {
  if (typeof error !== 'object' || error === null) return false;
  const e = error as { status?: unknown; expose?: unknown };
  return e.expose === true && typeof e.status === 'number' && e.status >= 400 && e.status < 500;
}
