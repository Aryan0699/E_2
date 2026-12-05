import type { TokenSpending } from './token-spending.js';
import type {
  ExecutionStepRecord,
  ExecutionStepStatus,
  ExecutionTicket,
  ExecutionTicketStatus,
} from '../domain/execution-ticket.js';
import type { TransactionRequest } from '../domain/transaction-request.js';

/**
 * Narrow dependency interfaces for the execution service. The service never imports SQLite or an RPC client
 * directly, so either side can be replaced (another database, another chain client, a smart-account verifier)
 * without touching it.
 */

/** Where tickets and their step records live. The SQLite repository (`executionTicketStore`) fits this shape. */
export interface SubmittedStepRef {
  readonly ticketId: string;
  readonly stepIndex: number;
}

export interface BlockingWalletClaim {
  readonly ticketId: string;
  readonly stepIndex: number;
  readonly attemptId: string;
  readonly status: 'claiming' | 'signing';
  readonly chainId: number;
  readonly walletAddress: string;
  readonly createdAt: number;
}

export type ReleaseAttemptResult = 'released' | 'already_released' | 'invalid_state';

export interface ExecutionTicketStore {
  listSubmittedSteps(userId: string): readonly SubmittedStepRef[];
  atomic<T>(operation: () => T): T;
  authorizeWallet(ticketId: string, stepIndex: number, attemptId: string): boolean;
  releaseAttempt(ticketId: string, stepIndex: number, attemptId: string, authorized: boolean, now?: number): boolean;
  releaseAttemptIdempotent?(ticketId: string, stepIndex: number, attemptId: string, walletRejected?: boolean, now?: number): ReleaseAttemptResult;
  getActiveWalletClaim?(chainId: number, walletAddress: string, userId?: string): BlockingWalletClaim | undefined;
  listUnresolvedSigningSteps?(): readonly SubmittedStepRef[];
  /** Reads a ticket, applying expiry first. */
  get(id: string, now: number): ExecutionTicket | undefined;
  /** Compare-and-set move; undefined when the ticket is no longer in `from`. Throws on a forbidden move. */
  transition(id: string, change: {
    readonly from: ExecutionTicketStatus;
    readonly to: ExecutionTicketStatus;
    readonly executedSteps?: number;
    readonly reasonCode?: string;
    readonly now?: number;
  }): ExecutionTicket | undefined;
  listSteps(ticketId: string): ExecutionStepRecord[];
  listPendingSteps(): ExecutionStepRecord[];
  skipPrepared(ticketId: string, reasonCode: string, now: number, stepIndex?: number): void;
  claimForBroadcast(input: {
    readonly attemptId: string;
    readonly replaces?: string;
    readonly ticketId: string;
    readonly stepIndex: number;
    readonly now?: number;
  }): 'claimed' | 'step_taken' | 'wallet_busy';
  claimStep(input: {
    readonly attemptId?: string;
    readonly ticketId: string;
    readonly stepIndex: number;
    readonly txHash: string;
    readonly now?: number;
  }): 'claimed' | 'same' | 'step_taken' | 'hash_used';
  settleStep(input: {
    readonly expectedHash?: string;
    readonly ticketId: string;
    readonly stepIndex: number;
    readonly status: 'confirmed' | 'reverted' | 'mismatch';
    readonly tokenSpending?: TokenSpending;
    readonly txHash: string;
    readonly blockNumber: string;
    readonly nonce: number;
    readonly reasonCode?: string;
    readonly now?: number;
  }): void;
  releaseStep(ticketId: string, stepIndex: number): void;
}

export interface VerifyInput {
  readonly userId?: string;
  readonly request: TransactionRequest;
  /** The hash the client reported for this step. */
  readonly txHash: `0x${string}`;
  /** The transaction must be mined in a block after this one (the block the simulation forked from). */
  readonly afterBlock: bigint;
  /** The ticket being verified, and how it is executed (an Autopay ticket is sent as a vault call; see `expected`). */
  readonly ticketId?: string;
  readonly executionMode?: 'wallet' | 'autopay';
}

/** Fields compared between the mined transaction and the request. */
export type MismatchField =
  | 'chain_id'
  | 'to'
  | 'value'
  | 'data'
  | 'nonce'
  | 'gas'
  | 'max_fee_per_gas'
  | 'max_priority_fee_per_gas';

/**
 * What the chain says about a reported transaction:
 * - `confirmed` / `reverted`: mined, from the right account, after the simulation, matching the request.
 * - `mismatch`: the right account sent something else (on chain; cannot be undone).
 * - `not_for_ticket`: not a transaction for this step at all (another sender, or mined before the simulation);
 *   nothing about the ticket changes and the right hash can still be reported.
 * - `pending`: not mined (or not seen) within the wait; report the same hash again later.
 * - `unavailable`: the chain could not be asked (no RPC for the chain, RPC on another chain, RPC error).
 */
export type Verification =
  | {
    readonly kind: 'confirmed' | 'reverted';
    readonly tokenSpending?: TokenSpending;
    /** The mined transaction's hash: differs from the reported one when the wallet replaced it (speed up). */
    readonly txHash: `0x${string}`;
    readonly blockNumber: string;
    readonly nonce: number;
  }
  | {
    readonly kind: 'mismatch';
    readonly txHash: `0x${string}`;
    readonly blockNumber: string;
    readonly nonce: number;
    readonly field: MismatchField;
  }
  | { readonly kind: 'not_for_ticket'; readonly reason: 'wrong_sender' | 'mined_before_simulation' }
  | { readonly kind: 'pending' }
  | { readonly kind: 'unavailable'; readonly reason: 'no_rpc_for_chain' | 'rpc_wrong_chain' | 'rpc_error' };

export interface ReconcileInput {
  readonly userId?: string;
  readonly request: TransactionRequest;
  readonly afterBlock: bigint;
  readonly ticketId?: string;
  readonly executionMode?: 'wallet' | 'autopay';
}

export type ReconcileEvidence =
  | {
    readonly kind: 'found';
    readonly verification: Extract<Verification, { kind: 'confirmed' | 'reverted' }>;
  }
  | {
    /** Fields match, but no pinned nonce or reported hash ties this transaction to the attempt. */
    readonly kind: 'possible_match';
    readonly txHash: `0x${string}`;
    readonly blockNumber: string;
  }
  | {
    readonly kind: 'pending_mempool';
    readonly latestNonce: number;
    readonly pendingNonce: number;
    readonly latestBlock: string;
  }
  | {
    readonly kind: 'not_found';
    readonly latestNonce: number;
    readonly pendingNonce: number;
    readonly scannedFromBlock: string;
    readonly scannedToBlock: string;
  }
  | { readonly kind: 'unavailable'; readonly reason: 'no_rpc_for_chain' | 'rpc_wrong_chain' | 'rpc_error' };

/**
 * Checks a transaction the user's wallet reported as sent. Read-only: never signs or sends. One implementation per
 * kind of account (an EOA sends plain transactions; a smart account would be checked through its own path).
 */
export interface ExecutionVerifier {
  verify(input: VerifyInput): Promise<Verification>;
  reconcile?(input: ReconcileInput): Promise<ReconcileEvidence>;
}
