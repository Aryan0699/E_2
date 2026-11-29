import {
  BaseError,
  FeeCapTooLowError,
  InsufficientFundsError,
  IntrinsicGasTooLowError,
  NonceTooHighError,
  NonceTooLowError,
} from 'viem';

import type { ExecutionStep } from '../../domain/execution-intent.js';

/**
 * Fixed failure vocabulary for simulated steps.
 *
 * Node and contract messages are read only to choose one of these categories and are then discarded. A contract
 * controls its own revert text, so it can contain phishing or prompt-injection text; it must never be stored,
 * returned, or logged. A token can also fake a familiar message, so a category is a hint, not proof.
 */
export const FAILURE_REASONS = [
  'not_enough_eth',
  'not_enough_tokens',
  'nonce_mismatch',
  'nonce_out_of_range',
  'fee_too_low',
  'gas_too_low',
  'transfer_to_zero_address',
  'token_refused',
  'contract_reverted',
  'recipient_refused',
  'contract_call_failed',
  'intent_check_failed',
  'node_refused',
  'receipt_timeout',
  'out_of_gas_or_unknown',
] as const;

export type FailureReason = (typeof FAILURE_REASONS)[number];

type StepKind = ExecutionStep['kind'];

/** Category for a transaction the node refused before mining (no gas paid). */
export function classifyRejection(error: unknown, kind: StepKind): FailureReason {
  const byType = classifyViemError(error);
  if (byType) return byType;

  const text = errorText(error);
  // Patterns cover node wording (Anvil/Geth) and viem's wording of the same errors.
  if (/insufficient funds|exceeds the balance of the account/.test(text)) return 'not_enough_eth';
  if (/nonce/.test(text)) return 'nonce_mismatch';
  if (/max fee per gas less than block base fee|fee cap|underpriced/.test(text)) return 'fee_too_low';
  if (/intrinsic gas|gas too low|amount of gas .* is too low/.test(text)) return 'gas_too_low';
  // Gas estimation hit a revert: the node refused before mining, with the contract's reason.
  if (/revert/.test(text)) return revertCategory(text, kind);
  return 'node_refused';
}

/**
 * Category for a mined step that reverted (gas paid). `replayError` is the error from re-running the same call
 * read-only on the state just before the step, or undefined when the replay did not revert.
 */
export function classifyRevert(replayError: unknown, kind: StepKind): FailureReason {
  if (replayError === undefined) return 'out_of_gas_or_unknown';
  return revertCategory(errorText(replayError), kind);
}

function revertCategory(text: string, kind: StepKind): FailureReason {
  if (text === '') return 'out_of_gas_or_unknown';
  if (kind === 'contract_call') return 'contract_reverted';
  if (/insufficient balance|exceeds balance|transfer amount exceeds/.test(text)) return 'not_enough_tokens';
  // A native transfer only runs the recipient's code.
  if (kind === 'native_transfer') return 'recipient_refused';
  // The factory reverts when creation fails (address taken, constructor reverted); setup calls revert on bad roles.
  if (kind === 'contract_deploy' || kind === 'contract_setup') return 'contract_call_failed';
  if (/zero address/.test(text)) return 'transfer_to_zero_address';
  return 'token_refused';
}

function classifyViemError(error: unknown): FailureReason | undefined {
  if (!(error instanceof BaseError)) return undefined;
  if (error.walk((e) => e instanceof InsufficientFundsError)) return 'not_enough_eth';
  if (error.walk((e) => e instanceof NonceTooLowError || e instanceof NonceTooHighError)) return 'nonce_mismatch';
  if (error.walk((e) => e instanceof FeeCapTooLowError)) return 'fee_too_low';
  if (error.walk((e) => e instanceof IntrinsicGasTooLowError)) return 'gas_too_low';
  return undefined;
}

/** Lower-cased message chain used only for matching. Never returned. */
function errorText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; current !== undefined && current !== null && depth < 8; depth += 1) {
    if (current instanceof BaseError) {
      parts.push(current.shortMessage, current.details ?? '');
    } else if (current instanceof Error) {
      parts.push(current.message);
    } else {
      parts.push(String(current));
      break;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim().toLowerCase();
}
