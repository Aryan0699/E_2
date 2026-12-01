/**
 * Uniform, human-readable error messages across `core` boundaries (HTTP, WebSocket,
 * execution, and chat). Internal modules keep their typed Error subclasses and codes;
 * boundary mappers look up the user-facing message here.
 */
export const ERROR_MESSAGES: Readonly<Record<string, string>> = {
  // Auth
  MESSAGE_INVALID: 'The sign-in message is invalid.',
  NONCE_INVALID: 'The sign-in request expired. Try again.',
  SIGNATURE_INVALID: 'The wallet signature was not accepted.',
  TOKEN_INVALID: 'The sign-in step expired or is invalid. Try again.',
  TOKEN_EXPIRED: 'Your session expired. Sign in again.',
  CHAIN_NOT_ALLOWED: 'Switch your wallet to a supported network.',
  ACTOR_NOT_ALLOWED: 'This action requires a signed-in user session.',
  CREDENTIALS_INVALID: 'Wrong username or password.',
  USERNAME_TAKEN: 'That username is taken. Sign in instead, or choose another.',
  ACCOUNT_LOCKED: 'Too many wrong passwords. Try again later.',
  WALLET_TAKEN: 'This wallet belongs to another account.',
  WALLET_NOT_LINKED: 'This wallet is not linked to your account yet. Sign in with your wallet once to link it.',

  // HTTP / Validation / Chat
  VALIDATION_FAILED: 'Request is invalid',
  CHAT_BUSY: 'This chat is still answering your previous message',
  CHAT_TIMEOUT: 'The reply took too long and was stopped',
  FIREWALL_UNAVAILABLE: 'Input check is unavailable; try again shortly',
  INTERNAL_ERROR: 'Internal server error',

  // Execution HTTP & Service
  not_found: 'The requested resource was not found.',
  method_not_allowed: 'HTTP method not allowed.',
  unauthenticated: 'Authentication is required.',
  unsupported_media_type: 'Content-Type must be application/json.',
  body_too_large: 'Request body is too large.',
  invalid_input: 'Invalid request payload.',
  internal_error: 'Internal server error.',
  ticket_not_found: 'Execution ticket not found.',
  ticket_expired: 'This execution ticket has expired.',
  invalid_state: 'This action is not allowed in the ticket’s current state.',
  intent_hash_mismatch: 'The transaction intent hash does not match this ticket.',
  step_out_of_order: 'Transaction steps must be submitted in order.',
  step_already_submitted: 'This transaction step has already been submitted.',
  step_pending: 'A transaction step is still pending confirmation.',
  tx_hash_reused: 'This transaction hash has already been used.',
  tx_not_for_ticket: 'The submitted transaction does not match this ticket.',
  conflict: 'The request conflicts with the current ticket state.',
};

/** Returns the uniform user-facing message for `code`, or `fallback` / `code` if unmapped. */
export function errorMessage(code: string, fallback?: string): string {
  return ERROR_MESSAGES[code] ?? fallback ?? code;
}
