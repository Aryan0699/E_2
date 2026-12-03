import { ExecutionApiNetworkError, type ExecutionApi } from './api.js';
import { toSendParameters, type SendParameters } from './transaction.js';
import { FINAL_STATUSES, type BlockingWalletClaim, type Hex, type Ticket, type TicketUpdate } from './types.js';

/** The user's wallet, as the runner needs it. The app builds it from Wagmi; tests and scripts from viem. */
export interface WalletPort {
  /** The connected account, or undefined when not connected. */
  account(): Hex | undefined;
  chainId(): number | undefined;
  switchChain(chainId: number): Promise<void>;
  /** Optional live-network preflight (balance, gas estimation, pending nonce) before claiming/sending. */
  preflight?(parameters: SendParameters): Promise<void>;
  /** Opens the wallet's confirmation; resolves with the hash once the user signed and it was sent. */
  sendTransaction(parameters: SendParameters): Promise<Hex>;
}

/**
 * Where a sent hash is kept until the backend has it (e.g. localStorage). If the page reloads between "the wallet
 * sent it" and "the backend recorded it", the runner reports the kept hash instead of asking the wallet to send the
 * step again: sending twice would pay twice.
 */
export interface PendingHashStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

export interface RunnerDependencies {
  readonly api: ExecutionApi;
  readonly wallet: WalletPort;
  readonly pending: PendingHashStore;
  /** May become aborted when the review screen closes. A wallet response already in flight is still reported. */
  readonly reviewSignal?: AbortSignal;
  /** Progress for the screen. */
  readonly onProgress?: (progress: RunnerProgress) => void;
  /** Attempts to report a hash before giving up (network errors only). Default 5. */
  readonly reportAttempts?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export type RunnerProgress =
  | { readonly phase: 'switching_chain'; readonly stepIndex: number; readonly chainId: number }
  | { readonly phase: 'preflight'; readonly stepIndex: number }
  | { readonly phase: 'claiming'; readonly stepIndex: number }
  | { readonly phase: 'waiting_for_wallet'; readonly stepIndex: number }
  | { readonly phase: 'reporting'; readonly stepIndex: number; readonly txHash: Hex }
  | { readonly phase: 'confirming'; readonly stepIndex: number; readonly txHash: Hex };

export type RunnerOutcome =
  | { readonly outcome: 'succeeded'; readonly ticket: Ticket }
  | { readonly outcome: 'submitted'; readonly ticket: Ticket }
  | { readonly outcome: 'paused' }
  /** The chain said no (reverted, or the wallet sent something else); `ticket.reasonCode` says why. */
  | { readonly outcome: 'failed'; readonly ticket: Ticket }
  /** The user declined in the wallet; the ticket was rejected so nothing else can be sent. */
  | { readonly outcome: 'rejected_in_wallet'; readonly ticket?: Ticket }
  /** The backend refused an action (code from docs/execution.md). */
  | { readonly outcome: 'refused'; readonly code: string; readonly ticket?: Ticket; readonly blockingClaim?: BlockingWalletClaim }
  /** The connected account is not the one that must sign. Nothing was sent. */
  | { readonly outcome: 'wrong_account'; readonly expected: string }
  /** Live network preflight failed before claiming or sending. Nothing was sent. */
  | { readonly outcome: 'preflight_failed'; readonly stepIndex: number; readonly error: unknown }
  /** Wallet invocation failed before broadcast (disconnected, wrong chain, invalid params); claim released. */
  | { readonly outcome: 'wallet_invocation_failed'; readonly stepIndex: number; readonly error?: unknown }
  /** Wallet broadcast outcome is uncertain (interrupted/ambiguous error); never auto-resend. */
  | { readonly outcome: 'uncertain_broadcast'; readonly stepIndex: number; readonly error?: unknown }
  /** Sent, but the backend could not be told. The hash is kept; running again reports it, never re-sends. */
  | { readonly outcome: 'report_failed'; readonly stepIndex: number; readonly txHash: Hex }
  /** The backend says the reported transaction is not this step's (should not happen with an honest wallet). */
  | { readonly outcome: 'not_for_ticket'; readonly stepIndex: number };

export function pendingKey(ticketId: string, stepIndex: number): string {
  return `execution:${ticketId}:step:${stepIndex}`;
}

/**
 * Approves (if needed) and sends every remaining step in order, one at a time:
 *
 *   for each undecided transaction:
 *     already submitted?        → skip to the next undecided item (never send again)
 *     hash kept from a reload?  → report it (never send again)
 *     otherwise                 → switch chain → wallet sends request N unchanged → keep hash → report → continue
 *
 * Safe to call again after any stop: it picks up where the ticket is. The backend decides what counts; this only
 * drives the wallet and reports what it sent.
 */
export async function runTicket(start: TicketUpdate, deps: RunnerDependencies): Promise<RunnerOutcome> {
  const { api, wallet, pending } = deps;
  const progress = deps.onProgress ?? (() => undefined);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let current = start;
  const ticketId = current.ticket.id;

  const expected = current.ticket.account.address;
  const connected = wallet.account();
  if (!connected || connected.toLowerCase() !== expected.toLowerCase()) return { outcome: 'wrong_account', expected };

  while (true) {
    if (wallet.account()?.toLowerCase() !== expected.toLowerCase()) return { outcome: 'wrong_account', expected };
    const refreshed = await api.getTicket(ticketId);
    if (!refreshed.ok) return { outcome: 'refused', code: refreshed.code };
    current = refreshed;
    const { ticket } = current;
    if (ticket.status === 'succeeded') return { outcome: 'succeeded', ticket };
    if (ticket.status === 'failed') return { outcome: 'failed', ticket };
    if (FINAL_STATUSES.has(ticket.status)) return { outcome: 'refused', code: ticket.status, ticket };

    const nextRequest = ticket.transactionRequests.find((request) => !current.steps.some((step) =>
      step.stepIndex === request.stepIndex && ['submitted', 'confirmed', 'skipped', 'failed', 'reverted', 'mismatch'].includes(step.status)));
    if (!nextRequest) return { outcome: 'submitted', ticket };
    const stepIndex = nextRequest.stepIndex;
    const request = ticket.transactionRequests[stepIndex - 1];
    if (!request) return { outcome: 'refused', code: 'invalid_state', ticket };
    const parents = request.dependsOn ?? [];
    if (parents.some((parent) => !current.steps.some((step) => step.stepIndex === parent && step.status === 'confirmed'))) {
      if (deps.reviewSignal?.aborted) return { outcome: 'paused' };
      if (Date.now() >= ticket.expiresAt) return { outcome: 'refused', code: 'ticket_expired', ticket };
      const submitted = current.steps.find((step) => parents.includes(step.stepIndex) && step.status === 'submitted');
      if (!submitted?.txHash) return { outcome: 'refused', code: 'step_pending', ticket };
      progress({ phase: 'confirming', stepIndex: submitted.stepIndex, txHash: submitted.txHash as Hex });
      // The shared job outlives its React view. Read the persisted state on the next loop;
      // a view-owned event waiter can disappear while MetaMask is open or during navigation.
      await sleep(1_000);
      continue;
    }
    const key = pendingKey(ticketId, stepIndex);
    const recorded = current.steps.find((step) => step.stepIndex === stepIndex && step.status === 'submitted');
    const claiming = current.steps.find((step) => step.stepIndex === stepIndex && step.status === 'claiming');

    let txHash: Hex;
    let attemptId: string | undefined;
    if (recorded && recorded.txHash) {
      txHash = recorded.txHash;
      pending.remove(key);
    } else {
      const kept = pending.get(key);
      if (kept) {
        const separator = kept.indexOf(':');
        attemptId = separator < 0 ? undefined : kept.slice(0, separator);
        txHash = kept.slice(separator + 1) as Hex;
      } else if (current.steps.some((step) => step.stepIndex === stepIndex && step.status === 'signing')) {
        // Interrupted broadcast: never auto-resend an uncertain transaction.
        return { outcome: 'uncertain_broadcast', stepIndex };
      } else {
        if (deps.reviewSignal?.aborted) return { outcome: 'paused' }; // review for the user under same prompt
        if (wallet.chainId() !== request.chainId) {
          progress({ phase: 'switching_chain', stepIndex, chainId: request.chainId });
          try {
            await wallet.switchChain(request.chainId);
          } catch (error) {
            return { outcome: 'preflight_failed', stepIndex, error };
          }
        }
        if (deps.reviewSignal?.aborted) return { outcome: 'paused' };
        const params = toSendParameters(request);
        progress({ phase: 'claiming', stepIndex });
        const claimResult = await api.claimStep(ticketId, stepIndex, claiming?.attemptId ?? undefined);
        if (!claimResult.ok) {
          return {
            outcome: 'refused',
            code: claimResult.code,
            ...(claimResult.ticket ? { ticket: claimResult.ticket } : {}),
            ...(claimResult.blockingClaim ? { blockingClaim: claimResult.blockingClaim } : {}),
          };
        }
        attemptId = claimResult.steps.find((step) => step.stepIndex === stepIndex)?.attemptId ?? undefined;
        if (!attemptId) return { outcome: 'refused', code: 'invalid_state' };
        if (wallet.preflight) {
          progress({ phase: 'preflight', stepIndex });
          try {
            await wallet.preflight(params);
          } catch (error) {
            const released = await api.releaseClaim(ticketId, stepIndex, attemptId).catch(() => undefined);
            if (!released?.ok) return { outcome: 'refused', code: released && !released.ok ? released.code : 'release_failed' };
            return { outcome: 'preflight_failed', stepIndex, error };
          }
        }
        if (deps.reviewSignal?.aborted) {
          const released = await api.releaseClaim(ticketId, stepIndex, attemptId).catch(() => undefined);
          if (!released?.ok) return { outcome: 'refused', code: released && !released.ok ? released.code : 'release_failed' };
          return { outcome: 'paused' };
        }
        const authorization = await api.authorizeWallet(ticketId, stepIndex, attemptId).catch(() => undefined);
        if (!authorization) return { outcome: 'uncertain_broadcast', stepIndex };
        if (!authorization.ok) {
          const released = await api.releaseClaim(ticketId, stepIndex, attemptId).catch(() => undefined);
          if (!released?.ok) return { outcome: 'refused', code: released && !released.ok ? released.code : 'release_failed' };
          return { outcome: 'refused', code: authorization.code };
        }
        progress({ phase: 'waiting_for_wallet', stepIndex });
        try {
          txHash = await wallet.sendTransaction(params);
        } catch (error) {
          if (isUserRejection(error)) {
            const rejected = await api.releaseClaim(ticketId, stepIndex, attemptId, true).catch(() => undefined);
            if (!rejected?.ok) return { outcome: 'refused', code: rejected && !rejected.ok ? rejected.code : 'release_failed' };
            current = rejected;
            continue;
          }
          if (isConfirmedInvocationFailure(error)) {
            const released = await api.releaseClaim(ticketId, stepIndex, attemptId, false).catch(() => undefined);
            if (!released?.ok) return { outcome: 'refused', code: released && !released.ok ? released.code : 'release_failed' };
            return { outcome: 'wallet_invocation_failed', stepIndex, error };
          }
          // Ambiguous/interrupted error after claim: do NOT release or auto-resend.
          return { outcome: 'uncertain_broadcast', stepIndex, error };
        }
        pending.set(key, `${attemptId}:${txHash}`);
      }
      progress({ phase: 'reporting', stepIndex, txHash });
      const reported = await report(deps, ticketId, stepIndex, txHash, attemptId);
      if (reported === 'unreachable') return { outcome: 'report_failed', stepIndex, txHash };
      if (!reported.ok) {
        return { outcome: 'refused', code: reported.code, ...(reported.ticket ? { ticket: reported.ticket } : {}) };
      }
      pending.remove(key);
    }

    // Hash acknowledgement releases wallet ownership; receipts settle independently.

  }
}

async function report(
  deps: RunnerDependencies,
  ticketId: string,
  stepIndex: number,
  txHash: Hex,
  attemptId?: string,
): Promise<Awaited<ReturnType<ExecutionApi['submitStep']>> | 'unreachable'> {
  const attempts = deps.reportAttempts ?? 5;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const result = await deps.api.submitStep(ticketId, stepIndex, txHash, attemptId);
      if (result.ok || !result.retryable) return result;
    } catch (error) {
      if (!(error instanceof ExecutionApiNetworkError)) throw error;
    }
    if (attempt < attempts) await sleep(Math.min(8_000, 500 * 2 ** (attempt - 1)));
  }
  return 'unreachable';
}

/** EIP-1193 user rejection (code 4001), as viem/Wagmi wrap it, anywhere in the cause chain. */
export function isUserRejection(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 8; depth += 1) {
    const candidate = current as { name?: unknown; code?: unknown; cause?: unknown };
    if (candidate.name === 'UserRejectedRequestError' || candidate.code === 4001) return true;
    current = candidate.cause;
  }
  return false;
}

const CONFIRMED_INVOCATION_ERROR_NAMES = new Set([
  'ConnectorNotConnectedError',
  'ProviderNotFoundError',
  'ChainMismatchError',
  'SwitchChainError',
  'UnauthorizedProviderError',
  'UnsupportedProviderMethodError',
  'ChainDisconnectedError',
  'DisconnectedProviderError',
  'MethodNotFoundRpcError',
  'InvalidParamsRpcError',
  'EstimateGasExecutionError',
  'InsufficientFundsError',
]);

const CONFIRMED_INVOCATION_ERROR_CODES = new Set([4100, 4200, 4900, 4901, 4902, -32601, -32602]);

/** Confirmed pre-broadcast wallet invocation failures where no transaction could have been sent. */
export function isConfirmedInvocationFailure(error: unknown): boolean {
  for (let current: unknown = error, depth = 0; current && depth < 8; depth += 1) {
    const candidate = current as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
    if (typeof candidate.name === 'string' && CONFIRMED_INVOCATION_ERROR_NAMES.has(candidate.name)) return true;
    if (typeof candidate.code === 'number' && CONFIRMED_INVOCATION_ERROR_CODES.has(candidate.code)) return true;
    if (candidate.message === 'Wallet unavailable') return true;
    current = candidate.cause;
  }
  return false;
}
