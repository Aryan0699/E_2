import { isTerminal, type ExecutionStepRecord, type ExecutionTicket } from '../domain/execution-ticket.js';
import { getLogger, type Logger } from '../logger/logger.js';
import { safeReasonCode } from '../orchestrator/orchestrator.result.js';
import type { HostContext } from '../orchestrator/orchestrator.types.js';
import type { ExecutionTicketStore, ExecutionVerifier, Verification } from './execution.types.js';

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;
const INTENT_HASH = /^0x[0-9a-fA-F]{64}$/;

export type ExecutionErrorCode =
  /** No such ticket for this user (another user's ticket looks the same: its existence is not revealed). */
  | 'ticket_not_found'
  | 'ticket_expired'
  /** The ticket is not in a state that allows this action (e.g. approving twice, sending after it ended). */
  | 'invalid_state'
  /** The approval names a different intent than the one that was checked. */
  | 'intent_hash_mismatch'
  /** Steps are sent strictly in order: only step executedSteps + 1 can be submitted. */
  | 'step_out_of_order'
  /** This step already has a different transaction recorded. */
  | 'step_already_submitted'
  /** A sent transaction is still waiting for the chain: the ticket cannot be rejected under it. */
  | 'step_pending'
  | 'invalid_input'
  /** The hash was already used for another step or ticket. */
  | 'tx_hash_reused'
  /** The chain says this transaction is not one sent for this step (other sender, or older than the simulation). */
  | 'tx_not_for_ticket'
  /** Not mined (or not seen) yet: report the same hash again later. */
  | 'tx_pending'
  /** The chain could not be asked. */
  | 'verifier_unavailable'
  /** Someone else moved the ticket at the same time: read it again. */
  | 'conflict';

const RETRYABLE: ReadonlySet<ExecutionErrorCode> = new Set(['tx_pending', 'verifier_unavailable', 'conflict']);

export type ExecutionResponse =
  | { readonly ok: true; readonly ticket: ExecutionTicket; readonly steps: readonly ExecutionStepRecord[] }
  | {
    readonly ok: false;
    readonly code: ExecutionErrorCode;
    /** True when the same call may succeed later unchanged. */
    readonly retryable: boolean;
    /** The ticket as it is now, when the caller owns it. */
    readonly ticket?: ExecutionTicket;
  };

/**
 * The model's view of a ticket: status and counts only. Safe to return from a tool. Never addresses, amounts,
 * hashes or requests.
 */
export interface ExecutionStatus {
  readonly ticketId: string;
  readonly status: ExecutionTicket['status'];
  readonly stepCount: number;
  readonly executedSteps: number;
  readonly reasonCode: string | null;
}

export function toExecutionStatus(ticket: ExecutionTicket): ExecutionStatus {
  return {
    ticketId: ticket.id,
    status: ticket.status,
    stepCount: ticket.stepCount,
    executedSteps: ticket.executedSteps,
    reasonCode: ticket.reasonCode === null ? null : safeReasonCode(ticket.reasonCode),
  };
}

export interface ExecutionServiceDependencies {
  readonly store: ExecutionTicketStore;
  readonly verifier: ExecutionVerifier;
  /** Unix milliseconds. */
  readonly now?: () => number;
  /** Defaults to the shared logger; `null` disables logging. Logs ids, steps, actions and codes only. */
  readonly logger?: Logger | null;
}

/**
 * Moves an execution ticket forward on behalf of its owner, after prepare() handed it off:
 *
 *   approve(intentHash)            awaiting_approval → approved           the user accepts exactly what was checked
 *   submitStep(stepIndex, txHash)  approved/executing → executing → …    the wallet sent step N; the chain decides
 *   reject(reasonCode)             → rejected                             the user declined (review screen or wallet)
 *
 * It never signs or sends: the user's wallet does. Every call is checked against the trusted host context (the
 * ticket's owner), and every ticket move is compare-and-set, so concurrent calls cannot both win. Business outcomes
 * are returned as codes, never thrown.
 */
export class ExecutionService {
  readonly #store: ExecutionTicketStore;
  readonly #verifier: ExecutionVerifier;
  readonly #now: () => number;
  readonly #log: Logger | undefined;

  constructor(dependencies: ExecutionServiceDependencies) {
    this.#store = dependencies.store;
    this.#verifier = dependencies.verifier;
    this.#now = dependencies.now ?? (() => Date.now());
    const logger = dependencies.logger === undefined ? getLogger() : dependencies.logger;
    this.#log = logger?.child({ module: 'execution' });
  }

  /** The owner's full view of the ticket: real values, for the review screen. Never give it to the model. */
  getTicket(ticketId: string, context: HostContext): ExecutionResponse {
    const ticket = this.#owned(ticketId, context);
    if (!ticket) return this.#fail('get', ticketId, 'ticket_not_found');
    return this.#ok(ticket);
  }

  /** The user approves the checked request, naming the intent hash they were shown. */
  approve(ticketId: string, input: { readonly intentHash: string }, context: HostContext): ExecutionResponse {
    const ticket = this.#owned(ticketId, context);
    if (!ticket) return this.#fail('approve', ticketId, 'ticket_not_found');
    if (typeof input?.intentHash !== 'string' || !INTENT_HASH.test(input.intentHash)) {
      return this.#fail('approve', ticketId, 'invalid_input', ticket);
    }
    const sameIntent = input.intentHash.toLowerCase() === ticket.intentHash.toLowerCase();
    if (ticket.status === 'approved' && sameIntent) return this.#ok(ticket); // repeated click
    if (ticket.status === 'expired') return this.#fail('approve', ticketId, 'ticket_expired', ticket);
    if (ticket.status !== 'awaiting_approval') return this.#fail('approve', ticketId, 'invalid_state', ticket);
    if (!sameIntent) return this.#fail('approve', ticketId, 'intent_hash_mismatch', ticket);
    return this.#move('approve', ticket, { from: 'awaiting_approval', to: 'approved' });
  }

  /**
   * The user declined: on the review screen, or in the wallet before sending the next step. Refused while a sent
   * transaction is still waiting for the chain, because it may yet be mined.
   */
  reject(ticketId: string, input: { readonly reasonCode?: string }, context: HostContext): ExecutionResponse {
    const ticket = this.#owned(ticketId, context);
    if (!ticket) return this.#fail('reject', ticketId, 'ticket_not_found');
    if (isTerminal(ticket.status)) return this.#fail('reject', ticketId, 'invalid_state', ticket);
    if (this.#store.listSteps(ticket.id).some((step) => step.status === 'submitted')) {
      return this.#fail('reject', ticketId, 'step_pending', ticket);
    }
    const reasonCode = input?.reasonCode === undefined ? 'user_rejected' : safeReasonCode(input.reasonCode);
    return this.#move('reject', ticket, { from: ticket.status, to: 'rejected', reasonCode });
  }

  /**
   * The user's wallet sent step `stepIndex` as `txHash`. Waits for the chain (up to the configured timeout) and
   * records what it says. Call again with the same hash after `tx_pending`.
   */
  async submitStep(
    ticketId: string,
    input: { readonly stepIndex: number; readonly txHash: string },
    context: HostContext,
  ): Promise<ExecutionResponse> {
    let ticket = this.#owned(ticketId, context);
    if (!ticket) return this.#fail('submit', ticketId, 'ticket_not_found');
    const { stepIndex } = input ?? {};
    if (typeof input?.txHash !== 'string' || !TX_HASH.test(input.txHash) || !Number.isSafeInteger(stepIndex)) {
      return this.#fail('submit', ticketId, 'invalid_input', ticket);
    }
    const txHash = input.txHash.toLowerCase() as `0x${string}`;
    if (ticket.status === 'expired') return this.#fail('submit', ticketId, 'ticket_expired', ticket);
    if (ticket.status !== 'approved' && ticket.status !== 'executing') {
      return this.#fail('submit', ticketId, 'invalid_state', ticket);
    }
    if (stepIndex !== ticket.executedSteps + 1 || stepIndex > ticket.stepCount) {
      return this.#fail('submit', ticketId, 'step_out_of_order', ticket, stepIndex);
    }
    const request = ticket.transactionRequests[stepIndex - 1];
    if (!request || request.stepIndex !== stepIndex || ticket.simulatedBlock === null) {
      return this.#fail('submit', ticketId, 'invalid_state', ticket, stepIndex);
    }

    const claim = this.#store.claimStep({ ticketId: ticket.id, stepIndex, txHash, now: this.#now() });
    if (claim === 'hash_used') return this.#fail('submit', ticketId, 'tx_hash_reused', ticket, stepIndex);
    if (claim === 'step_taken') return this.#fail('submit', ticketId, 'step_already_submitted', ticket, stepIndex);

    // Something may be on chain from now on: the ticket leaves `approved` (it can no longer be treated as unsent).
    if (ticket.status === 'approved') {
      const started = this.#store.transition(ticket.id, { from: 'approved', to: 'executing', now: this.#now() });
      ticket = started ?? this.#store.get(ticket.id, this.#now());
      if (ticket?.status !== 'executing') return this.#fail('submit', ticketId, 'conflict', ticket, stepIndex);
    }

    let verification: Verification;
    try {
      verification = await this.#verifier.verify({ request, txHash, afterBlock: BigInt(ticket.simulatedBlock!) });
    } catch {
      verification = { kind: 'unavailable', reason: 'rpc_error' };
    }

    const current = ticket;
    switch (verification.kind) {
      case 'pending':
        return this.#fail('submit', ticketId, 'tx_pending', current, stepIndex);
      case 'unavailable':
        return this.#fail('submit', ticketId, 'verifier_unavailable', current, stepIndex);
      case 'not_for_ticket':
        this.#store.releaseStep(current.id, stepIndex);
        return this.#fail('submit', ticketId, 'tx_not_for_ticket', current, stepIndex);
      default:
        break;
    }

    // Steps of one account are mined in nonce order: step N must come after step N-1.
    const previous = this.#store.listSteps(current.id).find((step) => step.stepIndex === stepIndex - 1);
    if (previous?.nonce !== null && previous?.nonce !== undefined && verification.nonce <= previous.nonce) {
      this.#store.releaseStep(current.id, stepIndex);
      return this.#fail('submit', ticketId, 'tx_not_for_ticket', current, stepIndex);
    }

    const now = this.#now();
    const mined = { txHash: verification.txHash, blockNumber: verification.blockNumber, nonce: verification.nonce };
    if (verification.kind === 'confirmed') {
      if (!this.#settle({ ticketId: current.id, stepIndex, status: 'confirmed', ...mined, now })) {
        return this.#settledElsewhere(current, stepIndex);
      }
      const last = stepIndex === current.stepCount;
      return this.#move('submit', current, {
        from: 'executing',
        to: last ? 'succeeded' : 'executing',
        executedSteps: stepIndex,
      }, stepIndex);
    }
    const reasonCode = verification.kind === 'mismatch' ? `tx_mismatch_${verification.field}` : 'tx_reverted';
    if (!this.#settle({ ticketId: current.id, stepIndex, status: verification.kind, ...mined, reasonCode, now })) {
      return this.#settledElsewhere(current, stepIndex);
    }
    return this.#move('submit', current, { from: 'executing', to: 'failed', reasonCode }, stepIndex);
  }

  /** Records the chain's answer for a step; false when another call already settled it. */
  #settle(input: Parameters<ExecutionTicketStore['settleStep']>[0]): boolean {
    try {
      this.#store.settleStep(input);
      return true;
    } catch {
      return false;
    }
  }

  /** A concurrent call with the same hash settled the step first: report the ticket as it is now. */
  #settledElsewhere(ticket: ExecutionTicket, stepIndex: number): ExecutionResponse {
    const latest = this.#store.get(ticket.id, this.#now());
    return latest ? this.#ok(latest) : this.#fail('submit', ticket.id, 'conflict', undefined, stepIndex);
  }

  /** The ticket, only if it belongs to the caller. */
  #owned(ticketId: string, context: HostContext): ExecutionTicket | undefined {
    if (typeof ticketId !== 'string' || ticketId.length === 0 || ticketId.length > 128) return undefined;
    const ticket = this.#store.get(ticketId, this.#now());
    return ticket && ticket.userId === context?.userId ? ticket : undefined;
  }

  #move(
    action: string,
    ticket: ExecutionTicket,
    change: Parameters<ExecutionTicketStore['transition']>[1],
    stepIndex?: number,
  ): ExecutionResponse {
    let moved: ExecutionTicket | undefined;
    try {
      moved = this.#store.transition(ticket.id, { ...change, now: this.#now() });
    } catch {
      // The move became invalid between the read and the write (e.g. the ticket expired on the boundary).
      const latest = this.#store.get(ticket.id, this.#now());
      const code = latest?.status === 'expired' ? 'ticket_expired' : 'invalid_state';
      return this.#fail(action, ticket.id, code, latest, stepIndex);
    }
    if (!moved) return this.#fail(action, ticket.id, 'conflict', this.#store.get(ticket.id, this.#now()), stepIndex);
    this.#log?.info({
      ticketId: moved.id,
      action,
      status: moved.status,
      executedSteps: moved.executedSteps,
      ...(stepIndex === undefined ? {} : { stepIndex }),
      ...(moved.reasonCode === null ? {} : { reasonCode: moved.reasonCode }),
    }, 'execution ticket moved');
    return this.#ok(moved);
  }

  #ok(ticket: ExecutionTicket): ExecutionResponse {
    return { ok: true, ticket, steps: this.#store.listSteps(ticket.id) };
  }

  #fail(
    action: string,
    ticketId: string,
    code: ExecutionErrorCode,
    ticket?: ExecutionTicket,
    stepIndex?: number,
  ): ExecutionResponse {
    this.#log?.info({
      ticketId: typeof ticketId === 'string' ? ticketId.slice(0, 128) : 'invalid',
      action,
      code,
      ...(stepIndex === undefined || !Number.isSafeInteger(stepIndex) ? {} : { stepIndex }),
    }, 'execution action refused');
    return { ok: false, code, retryable: RETRYABLE.has(code), ...(ticket ? { ticket } : {}) };
  }
}

export function createExecutionService(dependencies: ExecutionServiceDependencies): ExecutionService {
  return new ExecutionService(dependencies);
}
