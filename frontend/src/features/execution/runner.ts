import { ExecutionApiNetworkError, type ExecutionApi } from './api.js';
import { toSendParameters, type SendParameters } from './transaction.js';
import { FINAL_STATUSES, type Hex, type Ticket, type TicketUpdate } from './types.js';

/** The user's wallet, as the runner needs it. The app builds it from Wagmi; tests and scripts from viem. */
export interface WalletPort {
  /** The connected account, or undefined when not connected. */
  account(): Hex | undefined;
  chainId(): number | undefined;
  switchChain(chainId: number): Promise<void>;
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
  /** Resolves with the first ticket update (current or future) that matches. */
  readonly waitFor: (predicate: (update: TicketUpdate) => boolean) => Promise<TicketUpdate>;
  /** Progress for the screen. */
  readonly onProgress?: (progress: RunnerProgress) => void;
  /** Attempts to report a hash before giving up (network errors only). Default 5. */
  readonly reportAttempts?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export type RunnerProgress =
  | { readonly phase: 'approving' }
  | { readonly phase: 'switching_chain'; readonly stepIndex: number; readonly chainId: number }
  | { readonly phase: 'waiting_for_wallet'; readonly stepIndex: number }
  | { readonly phase: 'reporting'; readonly stepIndex: number; readonly txHash: Hex }
  | { readonly phase: 'confirming'; readonly stepIndex: number; readonly txHash: Hex };

export type RunnerOutcome =
  | { readonly outcome: 'submitted'; readonly ticket: Ticket }
  | { readonly outcome: 'succeeded'; readonly ticket: Ticket }
  /** The chain said no (reverted, or the wallet sent something else); `ticket.reasonCode` says why. */
  | { readonly outcome: 'failed'; readonly ticket: Ticket }
  /** The user declined in the wallet; the ticket was rejected so nothing else can be sent. */
  | { readonly outcome: 'rejected_in_wallet'; readonly ticket?: Ticket }
  /** The backend refused an action (code from docs/execution.md). */
  | { readonly outcome: 'refused'; readonly code: string; readonly ticket?: Ticket; readonly blockingTicket?: { readonly ticketId: string; readonly stepIndex: number } }
  /** The connected account is not the one that must sign. Nothing was sent. */
  | { readonly outcome: 'wrong_account'; readonly expected: string }
  /** The wallet failed for another reason (not a user decline). Nothing was sent for this step; try again. */
  | { readonly outcome: 'wallet_error'; readonly stepIndex: number; readonly error: unknown }
  /** Sent, but the backend could not be told. The hash is kept; running again reports it, never re-sends. */
  | { readonly outcome: 'report_failed'; readonly stepIndex: number; readonly txHash: Hex }
  /** The backend says the reported transaction is not this step's (should not happen with an honest wallet). */
  | { readonly outcome: 'not_for_ticket'; readonly stepIndex: number };

export function pendingKey(ticketId: string, stepIndex: number): string {
  return `execution:${ticketId}:step:${stepIndex}`;
}

/** Wallet prompts are sequential; receipt verification is independent and never gates the next prompt. */
export async function runTicket(start: TicketUpdate, deps: RunnerDependencies): Promise<RunnerOutcome> {
  const { api, wallet, pending } = deps;
  const progress = deps.onProgress ?? (() => undefined);
  const ticketId = start.ticket.id;
  while (true) {
    const response = await api.getTicket(ticketId);
    if (!response.ok) return { outcome: 'refused', code: response.code };
    const { ticket, steps } = response;
    if (ticket.status === 'succeeded') return { outcome: 'succeeded', ticket };
    if (ticket.status === 'failed') return { outcome: 'failed', ticket };
    if (FINAL_STATUSES.has(ticket.status)) return { outcome: 'refused', code: ticket.status, ticket };
    const request = ticket.transactionRequests.find((item) => {
      const state = steps.find((step) => step.stepIndex === item.stepIndex)?.status;
      return state === undefined || state === 'prepared' || state === 'awaiting_wallet';
    });
    if (!request) return { outcome: 'submitted', ticket };
    const stepIndex = request.stepIndex;
    const key = pendingKey(ticketId, stepIndex);
    let txHash = pending.get(key) as Hex | null;
    let claimId = pending.get(`${key}:claim`) ?? undefined;
    if (!txHash) {
      const expected = ticket.account.address;
      const connected = wallet.account();
      if (!connected || connected.toLowerCase() !== expected.toLowerCase()) return { outcome: 'wrong_account', expected };
      if (steps.some((step) => step.status === 'awaiting_wallet')) return { outcome: 'refused', code: 'wallet_request_pending', ticket };
      const requestId = crypto.randomUUID();
      // A lost response is retried with the same request ID, never with a new claim.
      let claimed: Awaited<ReturnType<ExecutionApi['claimWallet']>> | undefined;
      for (let attempt = 0; attempt < (deps.reportAttempts ?? 5); attempt++) {
        try { claimed = await api.claimWallet(ticketId, stepIndex, requestId, ticket.intentHash); break; }
        catch (error) { if (!(error instanceof ExecutionApiNetworkError)) throw error; }
      }
      if (!claimed?.ok || !claimed.claimId) return { outcome: 'refused', code: claimed && !claimed.ok ? claimed.code : 'wallet_request_pending', ticket, ...(claimed && !claimed.ok && claimed.blockingTicket ? { blockingTicket: claimed.blockingTicket } : {}) };
      claimId = claimed.claimId;
      pending.set(`${key}:claim`, claimId);
      if (wallet.chainId() !== request.chainId) {
        progress({ phase: 'switching_chain', stepIndex, chainId: request.chainId });
        try { await wallet.switchChain(request.chainId); }
        catch (error) {
          await api.finishWallet(ticketId, stepIndex, claimId, 'release', 'chain_switch_failed');
          pending.remove(`${key}:claim`);
          return { outcome: 'wallet_error', stepIndex, error };
        }
      }
      let parameters: SendParameters;
      try { parameters = toSendParameters(request); }
      catch (error) {
        await api.finishWallet(ticketId, stepIndex, claimId, 'release', 'invalid_transaction_parameters');
        pending.remove(`${key}:claim`);
        return { outcome: 'wallet_error', stepIndex, error };
      }
      progress({ phase: 'waiting_for_wallet', stepIndex });
      try { txHash = await wallet.sendTransaction(parameters); }
      catch (error) {
        if (!isUserRejection(error)) {
          if (isDefinitePreSendError(error)) {
            const released = await api.finishWallet(ticketId, stepIndex, claimId, 'release', 'wallet_preflight_failed');
            if (released.ok) pending.remove(`${key}:claim`);
          }
          return { outcome: 'wallet_error', stepIndex, error };
        }
        const skipped = await api.finishWallet(ticketId, stepIndex, claimId, 'skip');
        if (!skipped.ok) return { outcome: 'refused', code: skipped.code, ticket };
        pending.remove(`${key}:claim`);
        continue;
      }
      pending.set(key, txHash);
    }
    progress({ phase: 'reporting', stepIndex, txHash });
    const reported = await report(deps, ticketId, stepIndex, txHash, claimId);
    if (reported === 'unreachable') return { outcome: 'report_failed', stepIndex, txHash };
    if (!reported.ok) return { outcome: 'refused', code: reported.code, ...(reported.ticket ? { ticket: reported.ticket } : {}) };
    pending.remove(key);
    pending.remove(`${key}:claim`);
  }
}

async function report(
  deps: RunnerDependencies,
  ticketId: string,
  stepIndex: number,
  txHash: Hex,
  claimId?: string,
): Promise<Awaited<ReturnType<ExecutionApi['submitStep']>> | 'unreachable'> {
  const attempts = deps.reportAttempts ?? 5;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const result = await deps.api.submitStep(ticketId, stepIndex, txHash, claimId);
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


/** These local SDK validation failures occur before eth_sendTransaction. RPC/network errors remain uncertain. */
export function isDefinitePreSendError(error: unknown): boolean {
  const names = new Set(['ConnectorNotConnectedError', 'ConnectorAccountNotFoundError',
    'ConnectorChainMismatchError', 'ChainMismatchError', 'AccountNotFoundError', 'InvalidAddressError']);
  for (let current: unknown = error, depth = 0; current && depth < 8; depth++) {
    const candidate = current as { name?: string; cause?: unknown };
    if (candidate.name && names.has(candidate.name)) return true;
    current = candidate.cause;
  }
  return false;
}
