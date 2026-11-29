import { isTerminal, type ExecutionStepRecord, type ExecutionTicket } from '../domain/execution-ticket.js';
import { getLogger, type Logger } from '../logger/logger.js';
import { safeReasonCode } from '../orchestrator/orchestrator.result.js';
import type { HostContext } from '../orchestrator/orchestrator.types.js';
import type { ExecutionEvents, TicketUpdate } from './execution-events.js';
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
  /** Submit the first undecided item; preceding hashes may still be pending. */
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
  /** Someone else moved the ticket at the same time: read it again. */
  | 'conflict'
  | 'wallet_request_pending';

const RETRYABLE: ReadonlySet<ExecutionErrorCode> = new Set(['conflict']);

export type VerifyStepResult =
  | { readonly outcome: 'settled'; readonly ticket: ExecutionTicket }
  | { readonly outcome: 'released'; readonly code: 'tx_not_for_ticket'; readonly ticket: ExecutionTicket }
  | { readonly outcome: 'waiting'; readonly code: 'tx_pending' | 'verifier_unavailable' }
  | { readonly outcome: 'skipped' };

export type ExecutionResponse =
  | { readonly ok: true; readonly ticket: ExecutionTicket; readonly steps: readonly ExecutionStepRecord[]; readonly claimId?: string }
  | {
    readonly ok: false;
    readonly code: ExecutionErrorCode;
    /** True when the same call may succeed later unchanged. */
    readonly retryable: boolean;
    readonly blockingTicket?: { readonly ticketId: string; readonly stepIndex: number };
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
  /** Every ticket change is published here (e.g. to SSE streams). */
  readonly events?: ExecutionEvents;
  /** Called after a step is recorded, so the chain can be checked in the background (StepWatcher.track). */
  readonly onStepSubmitted?: (ref: { readonly ticketId: string; readonly stepIndex: number }) => void;
}

/**
 * Moves an execution ticket forward on behalf of its owner, after prepare() handed it off:
 *
 *   approve(intentHash)            awaiting_approval → approved           the user accepts exactly what was checked
 *   submitStep(stepIndex, txHash)  approved/executing → executing          the wallet sent step N; returns at once
 *   verifyStep(stepIndex)          executing → executing/succeeded/failed  background: the chain decides
 *   reject(reasonCode)             skip unsent items                     broadcasts remain watched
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
  readonly #events: ExecutionEvents | undefined;
  readonly #onStepSubmitted: ExecutionServiceDependencies['onStepSubmitted'];

  constructor(dependencies: ExecutionServiceDependencies) {
    this.#events = dependencies.events;
    this.#onStepSubmitted = dependencies.onStepSubmitted;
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

  /** Cancel only unsent items; submitted hashes continue to be verified. */
  reject(ticketId: string, input: { readonly reasonCode?: string }, context: HostContext): ExecutionResponse {
    const ticket = this.#owned(ticketId, context);
    if (!ticket) return this.#fail('reject', ticketId, 'ticket_not_found');
    if (isTerminal(ticket.status)) return this.#fail('reject', ticketId, 'invalid_state', ticket);
    if (this.#store.listSteps(ticket.id).some((step) => step.status === 'awaiting_wallet')) return this.#fail('reject', ticketId, 'wallet_request_pending', ticket);
    this.#store.skipPrepared(ticketId, input?.reasonCode === undefined ? 'user_rejected' : safeReasonCode(input.reasonCode), this.#now());
    return this.#refresh(ticketId);

  }

  claimWallet(ticketId: string, input: { stepIndex: number; requestId: string; intentHash: string }, context: HostContext): ExecutionResponse {
    const ticket = this.#owned(ticketId, context);
    if (!ticket) return this.#fail('claim', ticketId, 'ticket_not_found');
    if (!Number.isSafeInteger(input.stepIndex) || input.stepIndex < 1 || input.stepIndex > ticket.stepCount || typeof input.requestId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(input.requestId)) return this.#fail('claim', ticketId, 'invalid_input', ticket);
    if (input.intentHash !== ticket.intentHash) return this.#fail('claim', ticketId, 'intent_hash_mismatch', ticket);
    if (isTerminal(ticket.status)) return this.#fail('claim', ticketId, ticket.status === 'expired' ? 'ticket_expired' : 'invalid_state', ticket);
    const steps = this.#store.listSteps(ticketId);
    if (steps.some((step) => step.status === 'mismatch' || step.reasonCode === 'tx_not_for_ticket')) return this.#fail('claim', ticketId, 'invalid_state', ticket);
    const next = ticket.transactionRequests.find((request) => !steps.some((step) => step.stepIndex === request.stepIndex && step.status !== 'prepared' && step.status !== 'awaiting_wallet'));
    if (next?.stepIndex !== input.stepIndex) return this.#fail('claim', ticketId, 'step_out_of_order', ticket);
    if (steps.some((step) => step.status === 'skipped') && ticket.transactionRequests.some((request) => request.nonce !== undefined)) return this.#fail('claim', ticketId, 'invalid_state', ticket);
    const claim = this.#store.claimWallet(ticket, input.stepIndex, input.requestId, this.#now());
    if (!claim) return this.#fail('claim', ticketId, 'wallet_request_pending', ticket);
    if ('blockingTicket' in claim) return { ...this.#fail('claim', ticketId, 'wallet_request_pending', ticket), blockingTicket: claim.blockingTicket };
    const response = this.#ok(this.#store.get(ticketId, this.#now()) ?? ticket);
    this.#publish(response);
    return { ...response, ...claim };
  }

  finishWallet(ticketId: string, input: { stepIndex: number; claimId: string; action: 'skip' | 'release'; reasonCode?: string }, context: HostContext): ExecutionResponse {
    const ticket = this.#owned(ticketId, context);
    if (!ticket) return this.#fail('wallet', ticketId, 'ticket_not_found');
    if (!Number.isSafeInteger(input.stepIndex) || typeof input.claimId !== 'string') return this.#fail('wallet', ticketId, 'invalid_input', ticket);
    if (input.action === 'release' && !['chain_switch_failed', 'invalid_transaction_parameters', 'wallet_preflight_failed'].includes(input.reasonCode ?? '')) return this.#fail('wallet', ticketId, 'invalid_input', ticket);
    const step = this.#store.listSteps(ticketId).find((item) => item.stepIndex === input.stepIndex);
    if (input.action === 'skip' && step?.status === 'skipped') return this.#ok(ticket);
    if (!this.#store.finishWallet(ticketId, input.stepIndex, input.claimId, input.action, this.#now())) return this.#fail('wallet', ticketId, 'conflict', ticket);
    return this.#refresh(ticketId);
  }

  /**
   * The user's wallet sent step `stepIndex` as `txHash`. Records it and returns at once: the chain is checked in the
   * background (`verifyStep`, driven by the StepWatcher) and the outcome is published as a ticket update. Reporting
   * the same hash again is harmless.
   */
  submitStep(
    ticketId: string,
    input: { readonly stepIndex: number; readonly txHash: string; readonly claimId?: string },
    context: HostContext,
  ): ExecutionResponse {
    let ticket = this.#owned(ticketId, context);
    if (!ticket) return this.#fail('submit', ticketId, 'ticket_not_found');
    const { stepIndex } = input ?? {};
    if (typeof input?.txHash !== 'string' || !TX_HASH.test(input.txHash) || !Number.isSafeInteger(stepIndex)) {
      return this.#fail('submit', ticketId, 'invalid_input', ticket);
    }
    const txHash = input.txHash.toLowerCase() as `0x${string}`;
    const already = this.#store.listSteps(ticket.id).find((step) => step.stepIndex === stepIndex);
    if (already?.txHash === txHash) return this.#ok(ticket);
    if (already?.txHash) return this.#fail('submit', ticketId, 'step_already_submitted', ticket, stepIndex);
    if (ticket.status === 'expired') return this.#fail('submit', ticketId, 'ticket_expired', ticket);
    if (ticket.status !== 'approved' && ticket.status !== 'executing') {
      return this.#fail('submit', ticketId, 'invalid_state', ticket);
    }
    const steps = this.#store.listSteps(ticket.id);
    const existing = steps.find((step) => step.stepIndex === stepIndex);
    if (existing?.txHash === txHash) return this.#ok(ticket);
    const next = ticket.transactionRequests.find((request) => !steps.some((step) => step.stepIndex === request.stepIndex && step.status !== 'prepared' && step.status !== 'awaiting_wallet'));
    if (stepIndex !== next?.stepIndex || stepIndex > ticket.stepCount) return this.#fail('submit', ticketId, 'step_out_of_order', ticket, stepIndex);
    const request = ticket.transactionRequests[stepIndex - 1];
    if (!request || request.stepIndex !== stepIndex || ticket.simulatedBlock === null) {
      return this.#fail('submit', ticketId, 'invalid_state', ticket, stepIndex);
    }

    const claim = this.#store.claimStep({ ticketId: ticket.id, stepIndex, txHash, ...(input.claimId === undefined ? {} : { claimId: input.claimId }), now: this.#now() });
    if (claim === 'hash_used') return this.#fail('submit', ticketId, 'tx_hash_reused', ticket, stepIndex);
    if (claim === 'step_taken') return this.#fail('submit', ticketId, 'step_already_submitted', ticket, stepIndex);

    // Something may be on chain from now on: the ticket leaves `approved` (it can no longer be treated as unsent).
    if (ticket.status === 'approved') {
      const started = this.#store.transition(ticket.id, { from: 'approved', to: 'executing', now: this.#now() });
      ticket = started ?? this.#store.get(ticket.id, this.#now());
      if (ticket?.status !== 'executing') return this.#fail('submit', ticketId, 'conflict', ticket, stepIndex);
    }

    this.#log?.info({ ticketId: ticket.id, action: 'submit', stepIndex, status: ticket.status }, 'execution step submitted');
    const response = this.#ok(ticket);
    this.#publish(response);
    this.#onStepSubmitted?.({ ticketId: ticket.id, stepIndex });
    return response;
  }

  /**
   * Checks one submitted step on chain and records the outcome. Called by the StepWatcher, never by the user: it
   * takes no host context and only acts on a step that is still waiting.
   *
   * - `settled`: confirmed, reverted or mismatch recorded; the ticket moved (succeeded / executing / failed).
   * - `released`: the transaction is not for this ticket; the step is free again, the ticket unchanged.
   * - `waiting`: not mined yet, or the chain could not be asked; check again later.
   * - `skipped`: nothing to do (the step is no longer waiting, or the ticket is not executing).
   */
  async verifyStep(ref: { readonly ticketId: string; readonly stepIndex: number }): Promise<VerifyStepResult> {
    const { ticketId, stepIndex } = ref;
    const ticket = this.#store.get(ticketId, this.#now());
    const step = ticket ? this.#store.listSteps(ticketId).find((record) => record.stepIndex === stepIndex) : undefined;
    const request = ticket?.transactionRequests[stepIndex - 1];
    if (
      !ticket || ticket.status !== 'executing' || step?.status !== 'submitted' || !request
      || ticket.simulatedBlock === null
    ) {
      return { outcome: 'skipped' };
    }

    let verification: Verification;
    try {
      verification = await this.#verifier.verify({
        request,
        txHash: step.txHash as `0x${string}`,
        afterBlock: BigInt(ticket.simulatedBlock),
      });
    } catch {
      verification = { kind: 'unavailable', reason: 'rpc_error' };
    }

    if (verification.kind === 'pending') return { outcome: 'waiting', code: 'tx_pending' };
    if (verification.kind === 'unavailable') return { outcome: 'waiting', code: 'verifier_unavailable' };

    const peers = this.#store.listSteps(ticketId).filter((item) => item.nonce !== null && item.stepIndex !== stepIndex);
    const outOfOrder = verification.kind !== 'not_for_ticket' && peers.some((item) => item.stepIndex < stepIndex ? item.nonce! >= verification.nonce : item.nonce! <= verification.nonce);
    if (verification.kind === 'not_for_ticket' || outOfOrder) {
      if (!this.#settle({ ticketId, stepIndex, status: 'failed', txHash: step.txHash!, blockNumber: null, nonce: null, reasonCode: 'tx_not_for_ticket', now: this.#now() })) return { outcome: 'skipped' };
      this.#store.skipPrepared(ticketId, 'blocked_after_mismatch', this.#now());
      const response = this.#refresh(ticketId, { stepIndex, code: 'tx_not_for_ticket', txHash: step.txHash! });
      const latest = response.ok ? response.ticket : ticket;
      return { outcome: 'released', code: 'tx_not_for_ticket', ticket: latest };
    }
    const reasonCode = verification.kind === 'mismatch' ? `tx_mismatch_${verification.field}` : verification.kind === 'reverted' ? 'tx_reverted' : undefined;
    if (!this.#settle({ ticketId, stepIndex, status: verification.kind, txHash: verification.txHash,
      blockNumber: verification.blockNumber, nonce: verification.nonce,
      ...(verification.kind === 'confirmed' && verification.tokenSpending !== undefined ? { tokenSpending: verification.tokenSpending } : {}),
      ...(reasonCode ? { reasonCode } : {}), now: this.#now() })) return { outcome: 'skipped' };
    if (verification.kind === 'mismatch') this.#store.skipPrepared(ticketId, 'blocked_after_mismatch', this.#now());
    const response = this.#refresh(ticketId);
    return { outcome: 'settled', ticket: response.ok ? response.ticket : this.#store.get(ticketId, this.#now()) ?? ticket };
  }

  /** Aggregate actual item outcomes, never the index of the last receipt to arrive. */
  #refresh(ticketId: string, notice?: TicketUpdate['notice']): ExecutionResponse {
    const ticket = this.#store.get(ticketId, this.#now());
    if (!ticket) return this.#fail('progress', ticketId, 'ticket_not_found');
    let steps = this.#store.listSteps(ticketId);
    if (steps.some((step) => step.status === 'mismatch' || step.reasonCode === 'tx_not_for_ticket')) { this.#store.skipPrepared(ticketId, 'blocked_after_mismatch', this.#now()); steps = this.#store.listSteps(ticketId); }
    const confirmed = steps.filter((step) => step.status === 'confirmed').length;
    const complete = steps.length === ticket.stepCount && steps.every((step) => !['prepared', 'awaiting_wallet', 'submitted'].includes(step.status));
    const integrity = steps.find((step) => step.status === 'mismatch' || step.reasonCode === 'tx_not_for_ticket');
    let status: ExecutionTicket['status'] = ticket.status;
    if (complete) status = integrity ? 'failed' : confirmed === ticket.stepCount ? 'succeeded' : confirmed > 0 ? 'partially_succeeded' : steps.every((step) => step.status === 'skipped') ? 'rejected' : 'failed';
    // Reach executing before settling an all-skipped or mixed batch from approved.
    if (ticket.status === 'approved' && status !== 'approved' && status !== 'rejected') {
      this.#store.transition(ticketId, { from: 'approved', to: 'executing', now: this.#now() });
    }
    const current = this.#store.get(ticketId, this.#now())!;
    if (!complete && current.status !== 'executing') { const response = this.#ok(current); this.#publish(response, notice); return response; }
    if (isTerminal(current.status)) return this.#ok(current);
    return this.#move('progress', current, { from: current.status, to: status,
      executedSteps: confirmed, ...(complete && status !== 'succeeded' ? { reasonCode: integrity?.reasonCode ?? (status === 'rejected' ? steps.find((step) => step.reasonCode)?.reasonCode ?? 'user_rejected' : 'partial_execution') } : {}) }, undefined, notice);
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

  #publish(response: ExecutionResponse, notice?: TicketUpdate['notice']): void {
    if (!response.ok || !this.#events) return;
    this.#events.publish({ ticket: response.ticket, steps: response.steps, ...(notice ? { notice } : {}) });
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
    notice?: TicketUpdate['notice'],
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
    const response = this.#ok(moved);
    this.#publish(response, notice);
    return response;
  }

  #ok(ticket: ExecutionTicket): ExecutionResponse {
    const steps = this.#store.listSteps(ticket.id);
    const count = (status: ExecutionStepRecord['status']) => steps.filter((step) => step.status === status).length;
    const progress = { prepared: ticket.stepCount - steps.filter((step) => step.status !== 'prepared').length,
      awaitingWallet: count('awaiting_wallet'), submitted: count('submitted'), confirmed: count('confirmed'),
      skipped: count('skipped'), failed: count('failed') + count('reverted') + count('mismatch') };
    return { ok: true, ticket: { ...ticket, progress }, steps };
  }

  #fail(
    action: string,
    ticketId: string,
    code: ExecutionErrorCode,
    ticket?: ExecutionTicket,
    stepIndex?: number,
  ): Extract<ExecutionResponse, { ok: false }> {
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
