import { randomUUID } from 'node:crypto';
import { isTerminal, type ExecutionStepRecord, type ExecutionTicket } from '../domain/execution-ticket.js';
import { getLogger, type Logger } from '../logger/logger.js';
import { safeReasonCode } from '../orchestrator/orchestrator.result.js';
import type { HostContext } from '../orchestrator/orchestrator.types.js';
import type { ExecutionEvents, TicketUpdate } from './execution-events.js';
import type {
  BlockingWalletClaim,
  ExecutionTicketStore,
  ExecutionVerifier,
  ReconcileEvidence,
  Verification,
} from './execution.types.js';

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

export type ExecutionErrorCode =
  /** No such ticket for this user (another user's ticket looks the same: its existence is not revealed). */
  | 'ticket_not_found'
  | 'ticket_expired'
  /** The ticket is not in a state that allows this action (e.g. approving twice, sending after it ended). */
  | 'invalid_state'
  /** The approval names a different intent than the one that was checked. */
  | 'intent_hash_mismatch'
  /** Submit only the next undecided item in order; earlier receipts may still be pending. */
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
  | 'tx_pending'
  | 'verifier_unavailable'
  /** Someone else moved the ticket at the same time: read it again. */
  | 'conflict'
  | 'wallet_request_pending'
  | 'recipient_blocked';

const RETRYABLE: ReadonlySet<ExecutionErrorCode> = new Set(['conflict', 'tx_pending', 'verifier_unavailable']);

export type VerifyStepResult =
  | { readonly outcome: 'settled'; readonly ticket: ExecutionTicket }
  | { readonly outcome: 'released'; readonly code: 'tx_not_for_ticket'; readonly ticket: ExecutionTicket }
  | { readonly outcome: 'waiting'; readonly code: 'tx_pending' | 'verifier_unavailable' }
  | { readonly outcome: 'skipped' };

export type ReconcileOutcome =
  | 'recovered_on_chain'
  | 'released_unstarted'
  | 'already_settled'
  | 'possible_match'
  | 'pending_mempool'
  | 'not_found_on_chain';

export type ExecutionResponse =
  | {
    readonly ok: true;
    readonly ticket: ExecutionTicket;
    readonly steps: readonly ExecutionStepRecord[];
    readonly reconcile?: {
      readonly outcome: ReconcileOutcome;
      readonly evidence?: Extract<ReconcileEvidence, { kind: 'possible_match' | 'pending_mempool' | 'not_found' }>;
    };
  }
  | {
    readonly ok: false;
    readonly code: ExecutionErrorCode;
    /** True when the same call may succeed later unchanged. */
    readonly retryable: boolean;
    /** The ticket as it is now, when the caller owns it. */
    readonly ticket?: ExecutionTicket;
    /** Present on `wallet_request_pending` when the blocking claim belongs to the same user. */
    readonly blockingClaim?: BlockingWalletClaim;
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
  /** Every ticket change is published here (e.g. to WebSocket subscribers). */
  readonly events?: ExecutionEvents;
  /** Host workflow cancellation gate. Never blocks reporting/verifying already broadcast transactions. */
  readonly mayRequestWallet?: (ticket: ExecutionTicket) => boolean;
  /** Rechecks the current blocklist before opening the wallet, including tickets prepared earlier. */
  readonly hasBlockedRecipient?: (ticket: ExecutionTicket) => boolean;
  readonly onStepSubmitted?: (ref: { ticketId: string; stepIndex: number }) => void;
}

/**
 * Moves an execution ticket forward on behalf of its owner, after prepare() handed it off:
 *
 *   approve(intentHash)            awaiting_approval → approved           the user accepts exactly what was checked
 *   submitStep(stepIndex, txHash)  approved/executing → executing          the wallet sent step N; returns at once
 *   verifyStep(stepIndex)          executing → executing/succeeded/failed  the chain decides
 *   reject(reasonCode)             → rejected                             the user declined (review screen or wallet)
 *
 * It never signs or sends: the user's wallet does. Every call is checked against the trusted host context (the
 * ticket's owner), and every ticket move is compare-and-set, so concurrent calls cannot both win. Business outcomes
 * are returned as codes, never thrown.
 */
export class ExecutionService {
  listSubmittedSteps(context: HostContext) {
    return this.#store.listSubmittedSteps(context.userId);
  }

  readonly #store: ExecutionTicketStore;
  readonly #verifier: ExecutionVerifier;
  readonly #now: () => number;
  readonly #log: Logger | undefined;
  readonly #events: ExecutionEvents | undefined;
  readonly #mayRequestWallet: ExecutionServiceDependencies['mayRequestWallet'];
  readonly #hasBlockedRecipient: ExecutionServiceDependencies['hasBlockedRecipient'];
  readonly #onStepSubmitted: ExecutionServiceDependencies['onStepSubmitted'];

  constructor(dependencies: ExecutionServiceDependencies) {
    this.#events = dependencies.events;
    this.#mayRequestWallet = dependencies.mayRequestWallet;
    this.#hasBlockedRecipient = dependencies.hasBlockedRecipient;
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

  /**
   * The user declined: on the review screen, or in the wallet before sending the next step. Refused while a sent
   * transaction is still waiting for the chain, because it may yet be mined.
   */
  reject(ticketId: string, input: { readonly reasonCode?: string }, context: HostContext): ExecutionResponse {
    const response = this.#store.atomic(() => this.#reject(ticketId, input, context));
    this.#publish(response);
    return response;
  }

  #reject(ticketId: string, input: { readonly reasonCode?: string }, context: HostContext): ExecutionResponse {
    const ticket = this.#owned(ticketId, context);
    if (!ticket) return this.#fail('reject', ticketId, 'ticket_not_found');
    if (isTerminal(ticket.status)) return this.#fail('reject', ticketId, 'invalid_state', ticket);
    if (this.#store.listSteps(ticket.id).some((step) => step.status === 'claiming' || step.status === 'signing')) {
      return this.#fail('reject', ticketId, 'step_pending', ticket);
    }
    const reasonCode = input?.reasonCode === undefined ? 'user_rejected' : safeReasonCode(input.reasonCode);
    this.#store.skipPrepared(ticketId, reasonCode, this.#now());
    return this.#ok(this.#refreshTicket(ticketId));
  }

  /**
   * Atomically claims step `stepIndex` before the browser invokes the wallet, preventing concurrent runners from
   * initiating the same transaction. Wallet authorization is a separate transition after preflight.
   */
  claimStep(
    ticketId: string,
    input: { readonly stepIndex: number; readonly replaces?: string },
    context: HostContext,
  ): ExecutionResponse {
    const response = this.#store.atomic(() => this.#claimStep(ticketId, input, context));
    this.#publish(response);
    return response;
  }

  #claimStep(ticketId: string, input: { stepIndex: number; replaces?: string }, context: HostContext): ExecutionResponse {
    const ticket = this.#owned(ticketId, context);
    if (!ticket) return this.#fail('claim', ticketId, 'ticket_not_found');
    const { stepIndex } = input ?? {};
    if (this.#mayRequestWallet?.(ticket) === false) {
      this.#store.skipPrepared(ticketId, 'workflow_cancelled', this.#now());
      return this.#fail('claim', ticketId, 'invalid_state', this.#refreshTicket(ticketId));
    }
    if (!Number.isSafeInteger(stepIndex)) return this.#fail('claim', ticketId, 'invalid_input', ticket);
    if (ticket.status === 'expired') return this.#fail('claim', ticketId, 'ticket_expired', ticket);
    if (ticket.status !== 'awaiting_approval' && ticket.status !== 'approved' && ticket.status !== 'executing') {
      return this.#fail('claim', ticketId, 'invalid_state', ticket, stepIndex);
    }
    if (this.#hasBlockedRecipient?.(ticket)) {
      this.#store.skipPrepared(ticketId, 'recipient_blocked', this.#now());
      this.#store.transition(ticketId, { from: ticket.status, to: 'rejected', reasonCode: 'recipient_blocked', now: this.#now() });
      return this.#fail('claim', ticketId, 'recipient_blocked', this.#refreshTicket(ticketId));
    }
    if (this.#store.listSteps(ticketId).some((step) => step.status === 'mismatch')) return this.#fail('claim', ticketId, 'invalid_state', ticket, stepIndex);
    if (stepIndex !== this.#nextIndex(ticket) || stepIndex > ticket.stepCount) {
      return this.#fail('claim', ticketId, 'step_out_of_order', ticket, stepIndex);
    }
    const request = ticket.transactionRequests[stepIndex - 1];
    if (!request || request.stepIndex !== stepIndex || ticket.simulatedBlock === null) {
      return this.#fail('claim', ticketId, 'invalid_state', ticket, stepIndex);
    }

    if (request.dependsOn?.some((parent) => !this.#store.listSteps(ticketId).some((step) => step.stepIndex === parent && step.status === 'confirmed'))) {
      return this.#fail('claim', ticketId, 'step_pending', ticket, stepIndex);
    }

    if (this.#store.listSteps(ticketId).some((step) => step.status === 'skipped') && ticket.transactionRequests.some((item) => item.nonce !== undefined)) return this.#fail('claim', ticketId, 'invalid_state', ticket);
    const attemptId = randomUUID();
    const claim = this.#store.claimForBroadcast({
      ticketId: ticket.id, stepIndex, attemptId, now: this.#now(),
      ...(typeof input.replaces === 'string' ? { replaces: input.replaces } : {}),
    });
    if (claim === 'wallet_busy') {
      const blockingClaim = this.#store.getActiveWalletClaim?.(ticket.chainId, ticket.account.address, context.userId);
      return this.#fail('claim', ticketId, 'wallet_request_pending', ticket, stepIndex, blockingClaim);
    }
    if (claim === 'step_taken') return this.#fail('claim', ticketId, 'step_already_submitted', ticket, stepIndex);

    this.#log?.info({ ticketId: ticket.id, action: 'claim', stepIndex, status: ticket.status }, 'execution step claimed');
    return this.#ok(ticket);
  }

  authorizeWallet(ticketId: string, input: { stepIndex: number; attemptId: string }, context: HostContext): ExecutionResponse {
    try {
      const result = this.#store.atomic(() => {
        const ticket = this.#owned(ticketId, context);
        if (!ticket) return this.#fail('authorize', ticketId, 'ticket_not_found');
        if (this.#mayRequestWallet?.(ticket) === false) {
          if (typeof input.attemptId === 'string') this.#store.releaseAttempt(ticketId, input.stepIndex, input.attemptId, false);
          this.#store.skipPrepared(ticketId, 'workflow_cancelled', this.#now());
          return this.#fail('authorize', ticketId, 'invalid_state', this.#refreshTicket(ticketId));
        }
        if (this.#now() >= ticket.expiresAt) return this.#fail('authorize', ticketId, 'ticket_expired', ticket);
        if (isTerminal(ticket.status) || this.#store.listSteps(ticketId).some((step) => step.status === 'mismatch')) return this.#fail('authorize', ticketId, 'invalid_state', ticket);
        if (this.#hasBlockedRecipient?.(ticket)) {
          if (typeof input.attemptId === 'string') this.#store.releaseAttempt(ticketId, input.stepIndex, input.attemptId, false);
          this.#store.skipPrepared(ticketId, 'recipient_blocked', this.#now());
          this.#store.transition(ticketId, { from: ticket.status, to: 'rejected', reasonCode: 'recipient_blocked', now: this.#now() });
          return this.#fail('authorize', ticketId, 'recipient_blocked', this.#refreshTicket(ticketId));
        }
        if (ticket.transactionRequests[input.stepIndex - 1]?.dependsOn?.some((parent) => !this.#store.listSteps(ticketId).some((step) => step.stepIndex === parent && step.status === 'confirmed'))) return this.#fail('authorize', ticketId, 'step_pending', ticket);
        if (input.stepIndex !== this.#nextIndex(ticket) || typeof input.attemptId !== 'string' ||
          !this.#store.authorizeWallet(ticketId, input.stepIndex, input.attemptId)) {
          return this.#fail('authorize', ticketId, 'conflict', ticket);
        }
        const executing = ticket.status === 'executing' ? ticket : this.#store.transition(ticketId, {
          from: ticket.status, to: 'executing', now: this.#now(),
        });
        if (!executing) throw new Error('wallet authorization transition failed');
        return this.#ok(executing);
      });
      this.#publish(result);
      return result;
    } catch {
      return this.#fail('authorize', ticketId, 'conflict');
    }
  }

  /**
   * Releases an unauthorized claim or terminates a definitively rejected wallet attempt.
   */
  releaseClaim(
    ticketId: string,
    input: { readonly stepIndex: number; readonly attemptId?: string; readonly walletRejected?: boolean },
    context: HostContext,
  ): ExecutionResponse {
    const ticket = this.#owned(ticketId, context);
    if (!ticket) return this.#fail('release', ticketId, 'ticket_not_found');
    const { stepIndex } = input ?? {};
    if (!Number.isSafeInteger(stepIndex)) return this.#fail('release', ticketId, 'invalid_input', ticket);
    try {
      const response = this.#store.atomic(() => {
        if (!input.attemptId) return this.#fail('release', ticketId, 'invalid_state', ticket, stepIndex);
        const walletRejected = input.walletRejected === true;
        const outcome = this.#store.releaseAttemptIdempotent
          ? this.#store.releaseAttemptIdempotent(ticket.id, stepIndex, input.attemptId, walletRejected, this.#now())
          : (this.#store.releaseAttempt(ticket.id, stepIndex, input.attemptId, walletRejected, this.#now()) ? 'released' : 'invalid_state');
        if (outcome === 'invalid_state') {
          return this.#fail('release', ticketId, 'invalid_state', ticket, stepIndex);
        }
        if (outcome === 'already_released') {
          return this.#ok(this.#refreshTicket(ticketId));
        }
        const integrity = this.#store.listSteps(ticketId).find((step) => step.status === 'mismatch');
        if (integrity) {
          this.#store.skipPrepared(ticketId, integrity.reasonCode ?? 'tx_mismatch', this.#now());
          return this.#ok(this.#refreshTicket(ticketId));
        }
        if (!walletRejected) return this.#ok(this.#store.get(ticket.id, this.#now()) ?? ticket);
        this.#store.skipPrepared(ticketId, 'wallet_rejected', this.#now(), stepIndex);
        return this.#ok(this.#refreshTicket(ticketId));
      });
      this.#publish(response);
      return response;
    } catch {
      return this.#fail('release', ticketId, 'conflict');
    }
  }

  /**
   * The user's wallet sent step `stepIndex` as `txHash`. Records it and returns at once. Reporting the same hash
   * again is harmless. Never rejects a `'claiming'` / `'executing'` ticket due to TTL.
   */
  submitStep(
    ticketId: string,
    input: { readonly stepIndex: number; readonly txHash: string; readonly attemptId?: string },
    context: HostContext,
  ): ExecutionResponse {
    const ticket = this.#owned(ticketId, context);
    if (!ticket) return this.#fail('submit', ticketId, 'ticket_not_found');
    const { stepIndex } = input ?? {};
    if (typeof input?.txHash !== 'string' || !TX_HASH.test(input.txHash) || !Number.isSafeInteger(stepIndex)) {
      return this.#fail('submit', ticketId, 'invalid_input', ticket);
    }
    const txHash = input.txHash.toLowerCase() as `0x${string}`;
    if (this.#store.listSteps(ticketId).some((step) => step.stepIndex === stepIndex && step.txHash === txHash)) return this.#ok(ticket);
    if (this.#store.listSteps(ticketId).some((step) => step.stepIndex === stepIndex && step.txHash !== null)) return this.#fail('submit', ticketId, 'step_already_submitted', ticket, stepIndex);
    if (ticket.status === 'expired') return this.#fail('submit', ticketId, 'ticket_expired', ticket);
    if (ticket.status !== 'executing') {
      return this.#fail('submit', ticketId, 'invalid_state', ticket);
    }
    if (stepIndex !== this.#nextIndex(ticket) || stepIndex > ticket.stepCount) {
      return this.#fail('submit', ticketId, 'step_out_of_order', ticket, stepIndex);
    }
    const request = ticket.transactionRequests[stepIndex - 1];
    if (!request || request.stepIndex !== stepIndex || ticket.simulatedBlock === null) {
      return this.#fail('submit', ticketId, 'invalid_state', ticket, stepIndex);
    }

    const claim = this.#store.claimStep({ ticketId: ticket.id, stepIndex, txHash, now: this.#now(),
      ...(typeof input.attemptId === 'string' ? { attemptId: input.attemptId } : {}) });
    if (claim === 'hash_used') return this.#fail('submit', ticketId, 'tx_hash_reused', ticket, stepIndex);
    if (claim === 'step_taken') return this.#fail('submit', ticketId, 'step_already_submitted', ticket, stepIndex);

    this.#log?.info({ ticketId: ticket.id, action: 'submit', stepIndex, status: ticket.status }, 'execution step submitted');
    const response = this.#ok(ticket);
    this.#publish(response);
    this.#onStepSubmitted?.({ ticketId, stepIndex });
    return response;
  }

  /**
   * Checks one submitted step on chain and records the outcome. The WebSocket handler checks ownership
   * before calling it. Only a step that is still waiting can be settled.
   *
   * - `settled`: confirmed, reverted or mismatch recorded; the ticket moved (succeeded / executing / failed).
   * - `released`: the reported hash is unrelated; the authorized attempt remains blocked for reconciliation.
   * - `waiting`: not mined yet, or the chain could not be asked; check again later.
   * - `skipped`: nothing to do (the step is no longer waiting, or the ticket is not executing).
   */
  async verifyStep(ref: { readonly ticketId: string; readonly stepIndex: number }): Promise<VerifyStepResult> {
    const { ticketId, stepIndex } = ref;
    const ticket = this.#store.get(ticketId, this.#now());
    const step = ticket ? this.#store.listSteps(ticketId).find((record) => record.stepIndex === stepIndex) : undefined;
    const request = ticket?.transactionRequests[stepIndex - 1];
    if (
      !ticket || ticket.status !== 'executing' || step?.status !== 'submitted' || !step.txHash || !request
      || ticket.simulatedBlock === null
    ) {
      return { outcome: 'skipped' };
    }

    let verification: Verification;
    try {
      verification = await this.#verifier.verify({
        userId: ticket.userId,
        request,
        txHash: step.txHash as `0x${string}`,
        afterBlock: BigInt(ticket.simulatedBlock),
        ticketId: ticket.id,
        executionMode: ticket.executionMode ?? 'wallet',
      });
    } catch {
      verification = { kind: 'unavailable', reason: 'rpc_error' };
    }

    if (verification.kind === 'pending') return { outcome: 'waiting', code: 'tx_pending' };
    if (verification.kind === 'unavailable') return { outcome: 'waiting', code: 'verifier_unavailable' };

    // Steps of one account are mined in nonce order: step N must come after step N-1.
    const peers = this.#store.listSteps(ticketId).filter((record) => record.stepIndex !== stepIndex && record.nonce !== null);
    const outOfOrder = verification.kind !== 'not_for_ticket'
      && peers.some((peer) => peer.stepIndex < stepIndex ? peer.nonce! >= verification.nonce : peer.nonce! <= verification.nonce);
    if (verification.kind === 'not_for_ticket' || outOfOrder) {
      const released = this.#store.atomic(() => {
        const current = this.#store.listSteps(ticketId).find((record) => record.stepIndex === stepIndex);
        if (current?.status !== 'submitted' || current.txHash !== step.txHash || current.attemptId !== step.attemptId) return false;
        this.#store.releaseStep(ticketId, stepIndex);
        return true;
      });
      if (!released) return { outcome: 'skipped' };
      const latest = this.#store.get(ticketId, this.#now()) ?? ticket;
      this.#log?.info({ ticketId, action: 'verify', stepIndex, code: 'tx_not_for_ticket' }, 'execution step released');
      this.#publish(this.#ok(latest), { stepIndex, code: 'tx_not_for_ticket', txHash: step.txHash! });
      return { outcome: 'released', code: 'tx_not_for_ticket', ticket: latest };
    }

    try {
      const latest = this.#store.atomic(() => {
        const current = this.#store.listSteps(ticketId).find((record) => record.stepIndex === stepIndex);
        if (current?.status !== 'submitted' || current.attemptId !== step.attemptId) throw new Error('step attempt changed');
        return this.#settle(ticket, stepIndex, step.txHash!, verification);
      });
      this.#publish(this.#ok(latest));
      return { outcome: 'settled', ticket: latest };
    } catch {
      return { outcome: 'skipped' };
    }
  }

  /** may be metamask failed to respond the frontend that submitted 
   * Verify a user-supplied mined hash before attaching it to an interrupted attempt. */
  async recoverStep(ticketId: string, input: { stepIndex: number; attemptId: string; txHash: string }, context: HostContext): Promise<ExecutionResponse> {
    const ticket = this.#owned(ticketId, context);
    if (!ticket) return this.#fail('recover', ticketId, 'ticket_not_found');
    const { stepIndex, attemptId, txHash } = input;
    if (!Number.isSafeInteger(stepIndex) || typeof attemptId !== 'string' || !attemptId ||
        typeof txHash !== 'string' || !TX_HASH.test(txHash)) return this.#fail('recover', ticketId, 'invalid_input', ticket);
    const hash = txHash.toLowerCase() as `0x${string}`;
    const request = ticket.transactionRequests[stepIndex - 1];
    const step = this.#store.listSteps(ticketId).find((record) => record.stepIndex === stepIndex);
    if (step?.txHash === hash) return this.#ok(ticket);
    if (ticket.status !== 'executing' || this.#nextIndex(ticket) !== stepIndex || !request ||
        ticket.simulatedBlock === null || step?.status !== 'signing' || step.attemptId !== attemptId) {
      return this.#fail('recover', ticketId, 'invalid_state', ticket, stepIndex);
    }
    const verification = await this.#verifier.verify({
      userId: ticket.userId,
      request,
      txHash: hash,
      afterBlock: BigInt(ticket.simulatedBlock),
      ticketId: ticket.id,
      executionMode: ticket.executionMode ?? 'wallet',
    }).catch(() => ({ kind: 'unavailable' as const }));
    if (verification.kind === 'pending') return this.#fail('recover', ticketId, 'tx_pending', ticket, stepIndex);
    if (verification.kind === 'unavailable') return this.#fail('recover', ticketId, 'verifier_unavailable', ticket, stepIndex);
    if ((verification.kind !== 'confirmed' && verification.kind !== 'reverted') || verification.txHash.toLowerCase() !== hash) {
      return this.#fail('recover', ticketId, 'tx_not_for_ticket', ticket, stepIndex);
    }
    try {
      const result = this.#store.atomic(() => {
        const current = this.#owned(ticketId, context);
        if (!current) return this.#fail('recover', ticketId, 'conflict', current, stepIndex);
        const currentStep = this.#store.listSteps(ticketId).find((record) => record.stepIndex === stepIndex);
        if (currentStep?.txHash === hash) return this.#ok(current);
        if (current.status !== 'executing' || this.#nextIndex(current) !== stepIndex || currentStep?.attemptId !== attemptId) {
          return this.#fail('recover', ticketId, 'conflict', current, stepIndex);
        }
        const peers = this.#store.listSteps(ticketId).filter((record) => record.stepIndex !== stepIndex && record.nonce !== null);
        if (peers.some((peer) => peer.stepIndex < stepIndex ? verification.nonce <= peer.nonce! : verification.nonce >= peer.nonce!)) {
          return this.#fail('recover', ticketId, 'tx_not_for_ticket', current, stepIndex);
        }
        const claim = this.#store.claimStep({ ticketId, stepIndex, attemptId, txHash: hash, now: this.#now() });
        if (claim !== 'claimed' && claim !== 'same') return this.#fail('recover', ticketId, claim === 'hash_used' ? 'tx_hash_reused' : 'conflict', current, stepIndex);
        return this.#ok(this.#settle(current, stepIndex, hash, verification));
      });
      this.#publish(result);
      return result;
    } catch {
      return this.#fail('recover', ticketId, 'conflict', ticket, stepIndex);
    }
  }

  /**
   * Reconciles an unresolved claiming/signing attempt using an optional hash or on-chain evidence.
   * Never releases a `signing` attempt based solely on an unchanged nonce.
   */
  async reconcileAttempt(
    ticketId: string,
    input: { readonly stepIndex: number; readonly attemptId: string; readonly txHash?: string },
    context: HostContext,
  ): Promise<ExecutionResponse> {
    if (typeof input?.txHash === 'string' && input.txHash.trim().length > 0) {
      return this.recoverStep(ticketId, {
        stepIndex: input.stepIndex,
        attemptId: input.attemptId,
        txHash: input.txHash.trim(),
      }, context);
    }
    const ticket = this.#owned(ticketId, context);
    if (!ticket) return this.#fail('reconcile', ticketId, 'ticket_not_found');
    const { stepIndex, attemptId } = input ?? {};
    if (!Number.isSafeInteger(stepIndex) || typeof attemptId !== 'string' || !attemptId) {
      return this.#fail('reconcile', ticketId, 'invalid_input', ticket);
    }
    const step = this.#store.listSteps(ticketId).find((record) => record.stepIndex === stepIndex);
    if (step && (step.status === 'submitted' || step.status === 'confirmed' || step.status === 'reverted')) {
      return { ...this.#ok(ticket), reconcile: { outcome: 'already_settled' } };
    }
    if (!step || step.attemptId !== attemptId || (step.status !== 'claiming' && step.status !== 'signing')) {
      return this.#fail('reconcile', ticketId, 'invalid_state', ticket, stepIndex);
    }
    if (step.status === 'claiming') {
      const released = this.#store.atomic(() => {
        const current = this.#owned(ticketId, context);
        if (!current) return this.#fail('reconcile', ticketId, 'ticket_not_found');
        const currentStep = this.#store.listSteps(ticketId).find((record) => record.stepIndex === stepIndex);
        if (currentStep?.status !== 'claiming' || currentStep.attemptId !== attemptId) {
          return this.#fail('reconcile', ticketId, 'conflict', current, stepIndex);
        }
        const outcome = this.#store.releaseAttemptIdempotent
          ? this.#store.releaseAttemptIdempotent(ticketId, stepIndex, attemptId, false, this.#now())
          : (this.#store.releaseAttempt(ticketId, stepIndex, attemptId, false, this.#now()) ? 'released' : 'invalid_state');
        if (outcome === 'invalid_state') return this.#fail('reconcile', ticketId, 'conflict', current, stepIndex);
        return { ...this.#ok(this.#refreshTicket(ticketId)), reconcile: { outcome: 'released_unstarted' as const } };
      });
      this.#publish(released);
      return released;
    }

    const request = ticket.transactionRequests[stepIndex - 1];
    if (ticket.status !== 'executing' || this.#nextIndex(ticket) !== stepIndex || !request || ticket.simulatedBlock === null) {
      return this.#fail('reconcile', ticketId, 'invalid_state', ticket, stepIndex);
    }
    if (!this.#verifier.reconcile) {
      return this.#fail('reconcile', ticketId, 'verifier_unavailable', ticket, stepIndex);
    }
    const evidence = await this.#verifier.reconcile({
      userId: ticket.userId,
      request,
      afterBlock: BigInt(ticket.simulatedBlock),
      ticketId: ticket.id,
      executionMode: ticket.executionMode ?? 'wallet',
    }).catch(() => ({ kind: 'unavailable' as const, reason: 'rpc_error' as const }));

    if (evidence.kind === 'unavailable') {
      return this.#fail('reconcile', ticketId, 'verifier_unavailable', ticket, stepIndex);
    }
    if (evidence.kind === 'pending_mempool') {
      return { ...this.#ok(ticket), reconcile: { outcome: 'pending_mempool', evidence } };
    }
    if (evidence.kind === 'possible_match') {
      return { ...this.#ok(ticket), reconcile: { outcome: 'possible_match', evidence } };
    }
    if (evidence.kind === 'not_found') {
      return { ...this.#ok(ticket), reconcile: { outcome: 'not_found_on_chain', evidence } };
    }

    const foundHash = evidence.verification.txHash.toLowerCase() as `0x${string}`;
    try {
      const result = this.#store.atomic(() => {
        const current = this.#owned(ticketId, context);
        if (!current) return this.#fail('reconcile', ticketId, 'conflict', current, stepIndex);
        const currentStep = this.#store.listSteps(ticketId).find((record) => record.stepIndex === stepIndex);
        if (currentStep?.txHash === foundHash) return { ...this.#ok(current), reconcile: { outcome: 'already_settled' as const } };
        if (current.status !== 'executing' || this.#nextIndex(current) !== stepIndex || currentStep?.attemptId !== attemptId) {
          return this.#fail('reconcile', ticketId, 'conflict', current, stepIndex);
        }
        const peers = this.#store.listSteps(ticketId).filter((record) => record.stepIndex !== stepIndex && record.nonce !== null);
        if (peers.some((peer) => peer.stepIndex < stepIndex ? evidence.verification.nonce <= peer.nonce! : evidence.verification.nonce >= peer.nonce!)) {
          return this.#fail('reconcile', ticketId, 'tx_not_for_ticket', current, stepIndex);
        }
        const claim = this.#store.claimStep({ ticketId, stepIndex, attemptId, txHash: foundHash, now: this.#now() });
        if (claim !== 'claimed' && claim !== 'same') {
          return this.#fail('reconcile', ticketId, claim === 'hash_used' ? 'tx_hash_reused' : 'conflict', current, stepIndex);
        }
        return { ...this.#ok(this.#settle(current, stepIndex, foundHash, evidence.verification)), reconcile: { outcome: 'recovered_on_chain' as const } };
      });
      this.#publish(result);
      return result;
    } catch {
      return this.#fail('reconcile', ticketId, 'conflict', ticket, stepIndex);
    }
  }

  /** Best-effort startup reconciliation for `signing` steps left unresolved across an app restart. */
  async reconcileSigningStepOnStartup(ref: { readonly ticketId: string; readonly stepIndex: number }): Promise<void> {
    if (!this.#verifier.reconcile) return;
    const ticket = this.#store.get(ref.ticketId, this.#now());
    const step = ticket ? this.#store.listSteps(ref.ticketId).find((record) => record.stepIndex === ref.stepIndex) : undefined;
    if (!ticket || !step?.attemptId || step.status !== 'signing') return;
    await this.reconcileAttempt(
      ref.ticketId,
      { stepIndex: ref.stepIndex, attemptId: step.attemptId },
      { userId: ticket.userId, walletId: ticket.account.address, sessionId: ticket.sessionId, source: 'api' },
    );
  }

  /** Called within the transaction that owns the step transition. */
  #settle(ticket: ExecutionTicket, stepIndex: number, expectedHash: string,
    verification: Extract<Verification, { kind: 'confirmed' | 'reverted' | 'mismatch' }>): ExecutionTicket {
    const now = this.#now();
    const confirmed = verification.kind === 'confirmed';
    const reasonCode = verification.kind === 'mismatch' ? `tx_mismatch_${verification.field}` : 'tx_reverted';
    this.#store.settleStep({
      ticketId: ticket.id, stepIndex, status: verification.kind, expectedHash,
      txHash: verification.txHash, blockNumber: verification.blockNumber, nonce: verification.nonce, now,
      ...(confirmed ? { ...(verification.tokenSpending === undefined ? {} : { tokenSpending: verification.tokenSpending }) } : { reasonCode }),
    });
    if (verification.kind === 'mismatch') this.#store.skipPrepared(ticket.id, reasonCode, now);
    return this.#refreshTicket(ticket.id);
  }

  #nextIndex(ticket: ExecutionTicket): number {
    const steps = this.#store.listSteps(ticket.id);
    return ticket.transactionRequests.find((request) => !steps.some((step) => step.stepIndex === request.stepIndex && !['claiming', 'signing'].includes(step.status)))?.stepIndex ?? ticket.stepCount + 1;
  }

  #refreshTicket(id: string): ExecutionTicket {
    const ticket = this.#store.get(id, this.#now())!;
    for (const request of ticket.transactionRequests) {
      if (request.dependsOn?.some((parent) => this.#store.listSteps(id).some((step) => step.stepIndex === parent
        && ['skipped', 'failed', 'reverted', 'mismatch'].includes(step.status)))) {
        this.#store.skipPrepared(id, 'dependency_failed', this.#now(), request.stepIndex);
      }
    }
    const steps = this.#store.listSteps(id);
    const confirmed = steps.filter((step) => step.status === 'confirmed').length;
    const settled = steps.length === ticket.stepCount && steps.every((step) => !['claiming', 'signing', 'submitted'].includes(step.status));
    const integrity = steps.find((step) => step.status === 'mismatch');
    const status = settled ? integrity ? 'failed' : confirmed === ticket.stepCount ? 'succeeded' : confirmed > 0 ? 'partially_succeeded' : steps.every((step) => step.status === 'skipped') ? 'rejected' : 'failed' : ticket.status;
    if (isTerminal(ticket.status)) return ticket;
    const moved = status !== ticket.status || ticket.status === 'executing' ? this.#store.transition(id, {
      from: ticket.status, to: status, executedSteps: confirmed, now: this.#now(),
      ...(settled && status !== 'succeeded' ? { reasonCode: integrity?.reasonCode ?? (status === 'rejected' ? steps.find((step) => step.reasonCode)?.reasonCode ?? 'user_rejected' : 'partial_execution') } : {}),
    }) : ticket;
    if (!moved) throw new Error('execution progress conflict');
    return moved;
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
    this.#publish(response);
    return response;
  }

  #ok(ticket: ExecutionTicket): Extract<ExecutionResponse, { ok: true }> {
    const steps = this.#store.listSteps(ticket.id);
    const count = (...statuses: string[]) => steps.filter((step) => statuses.includes(step.status)).length;
    return { ok: true, ticket: { ...ticket, progress: {
      confirmed: count('confirmed'), submitted: count('submitted'), awaitingWallet: count('claiming', 'signing'),
      skipped: count('skipped'), failed: count('reverted', 'mismatch', 'failed'), prepared: ticket.stepCount - steps.length,
    } }, steps };
  }

  #fail(
    action: string,
    ticketId: string,
    code: ExecutionErrorCode,
    ticket?: ExecutionTicket,
    stepIndex?: number,
    blockingClaim?: BlockingWalletClaim,
  ): ExecutionResponse {
    this.#log?.info({
      ticketId: typeof ticketId === 'string' ? ticketId.slice(0, 128) : 'invalid',
      action,
      code,
      ...(stepIndex === undefined || !Number.isSafeInteger(stepIndex) ? {} : { stepIndex }),
    }, 'execution action refused');
    return {
      ok: false,
      code,
      retryable: RETRYABLE.has(code),
      ...(ticket ? { ticket } : {}),
      ...(blockingClaim ? { blockingClaim } : {}),
    };
  }
}

export function createExecutionService(dependencies: ExecutionServiceDependencies): ExecutionService {
  return new ExecutionService(dependencies);
}
