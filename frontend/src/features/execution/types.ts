/**
 * The execution API's JSON, as served by core/src/execution/http (see docs/execution.md). Big numbers are decimal
 * strings; convert with BigInt() only where a value is used.
 */

export type Hex = `0x${string}`;

export type TicketStatus =
  | 'awaiting_approval'
  | 'approved'
  | 'executing'
  | 'partially_succeeded'
  | 'succeeded'
  | 'failed'
  | 'rejected'
  | 'expired';

export const FINAL_STATUSES: ReadonlySet<TicketStatus> = new Set(['partially_succeeded', 'succeeded', 'failed', 'rejected', 'expired']);

/** contracts/transaction-request.schema.json */
export interface TransactionRequest {
  readonly stepIndex: number;
  readonly dependsOn?: readonly number[];
  readonly chainId: number;
  readonly from: string;
  readonly to: string;
  readonly value: string;
  readonly data: string;
  readonly gas?: string;
  readonly nonce?: string;
  readonly maxFeePerGas?: string;
  readonly maxPriorityFeePerGas?: string;
}

export interface TokenChange {
  readonly token: string;
  readonly symbol: string | null;
  readonly decimals: number | null;
  /** Signed decimal string, in the token's smallest unit. */
  readonly change: string;
}

export type SimulatedTransfer = ({
  readonly from: string;
  readonly to: string;
  readonly value: string;
} & ({ readonly token: string } | { readonly kind: 'native' }));

/** What the simulation found (core/src/orchestrator/simulation-summary.ts). */
export interface SimulationSummary {
  readonly originalOutcomes?: readonly {
    readonly step: number;
    readonly status: string;
    readonly reasonCode: string | null;
    readonly executableStep: number | null;
  }[];
  readonly simulation: {
    readonly chainId: number;
    readonly blockNumber: string;
    readonly steps: number;
    readonly allSucceeded: boolean;
    readonly failedStep: number | null;
    readonly balanceChangesExplained: boolean;
    readonly notices: readonly string[];
    /** Deployed-contract checks: does what would be created match the request. Absent for transfers. */
    readonly intentChecks?: ReadonlyArray<{ readonly id: string; readonly passed: boolean }>;
  };
  readonly steps: ReadonlyArray<{
    readonly step: number;
    readonly kind: string;
    readonly status: string;
    readonly reasonCode: string | null;
    readonly gasUsed: string;
    readonly gasCost: string;
    readonly maxGasCost: string;
    /** This step alone: the account's native balance change in wei, gas included. Signed. */
    readonly nativeChange: string;
    readonly tokenChanges: readonly TokenChange[];
    readonly transfers?: readonly SimulatedTransfer[];
  }>;
  readonly total: {
    readonly nativeChange: string;
    readonly gasCost: string;
    readonly maxGasCost: string;
    readonly tokenChanges: readonly TokenChange[];
  };
}

export interface Ticket {
  readonly executionMode?: 'wallet' | 'autopay';
  readonly id: string;
  readonly requestId: string;
  readonly status: TicketStatus;
  /** The user approves exactly this. */
  readonly intentHash: Hex;
  readonly chainId: number;
  readonly account: { readonly type: string; readonly address: string };
  readonly transactionRequests: readonly TransactionRequest[];
  readonly warnings?: readonly string[];
  readonly plan?: { readonly originalStepCount: number; readonly keptSteps: readonly number[]; readonly droppedSteps: readonly { readonly stepIndex: number; readonly reasonCode: string }[] } | null;
  readonly progress?: { readonly prepared: number; readonly awaitingWallet: number; readonly submitted: number; readonly confirmed: number; readonly skipped: number; readonly failed: number };
  readonly stepCount: number;
  readonly executedSteps: number;
  readonly reasonCode: string | null;
  readonly simulation: SimulationSummary | null;
  /** Unix milliseconds. Only matters while awaiting approval. */
  readonly expiresAt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type StepStatus = 'prepared' | 'skipped' | 'failed' | 'claiming' | 'signing' | 'submitted' | 'confirmed' | 'reverted' | 'mismatch';

export interface StepRecord {
  readonly attemptId?: string | null;
  readonly stepIndex: number;
  readonly txHash: Hex | null;
  readonly status: StepStatus;
  readonly blockNumber: string | null;
  readonly nonce: number | null;
  readonly reasonCode: string | null;
}

/** One SSE `ticket` event: the whole current state. */
export interface TicketUpdate {
  readonly ticket: Ticket;
  readonly steps: readonly StepRecord[];
  /** About the transaction `txHash`: it is not for this ticket, and the step is free again. */
  readonly notice?: { readonly stepIndex: number; readonly code: 'tx_not_for_ticket'; readonly txHash: string };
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

export interface ReconcileInfo {
  readonly outcome: 'recovered_on_chain' | 'released_unstarted' | 'already_settled' | 'possible_match' | 'pending_mempool' | 'not_found_on_chain';
  readonly evidence?: {
    readonly kind: 'possible_match' | 'pending_mempool' | 'not_found';
    readonly txHash?: Hex;
    readonly blockNumber?: string;
    readonly latestNonce?: number;
    readonly pendingNonce?: number;
    readonly latestBlock?: string;
    readonly scannedFromBlock?: string;
    readonly scannedToBlock?: string;
  };
}

export type ApiResult =
  | { readonly ok: true; readonly ticket: Ticket; readonly steps: readonly StepRecord[]; readonly reconcile?: ReconcileInfo }
  | { readonly ok: false; readonly code: string; readonly retryable: boolean; readonly ticket?: Ticket; readonly blockingClaim?: BlockingWalletClaim };
