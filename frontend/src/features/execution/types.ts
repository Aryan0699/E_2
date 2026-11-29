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

/** What the simulation found (core/src/orchestrator/simulation-summary.ts). */
export interface SimulationSummary {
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
  }>;
  readonly total: {
    readonly nativeChange: string;
    readonly gasCost: string;
    readonly maxGasCost: string;
    readonly tokenChanges: readonly TokenChange[];
  };
}

/** A proposal step removed before approval because it failed in simulation. Proposal numbering. */
export interface DroppedStep {
  readonly stepIndex: number;
  readonly kind: string;
  readonly reasonCode: string;
  /** The step as proposed (absent on tickets from before this was recorded). */
  readonly to?: string;
  readonly value?: string;
  readonly data?: string;
  /** What the simulation reported for it. */
  readonly simulated?: { readonly status: string; readonly gasUsed: string; readonly gasCost: string } | null;
}

/** How the ticket's steps relate to the proposal (null on tickets from before this existed: nothing dropped). */
export interface StepPlan {
  readonly originalStepCount: number;
  /** keptSteps[i] = the proposal's number of transaction request i+1. */
  readonly keptSteps: readonly number[];
  readonly droppedSteps: readonly DroppedStep[];
}

export interface Ticket {
  readonly id: string;
  readonly requestId: string;
  readonly status: TicketStatus;
  /** The user approves exactly this. */
  readonly intentHash: Hex;
  readonly chainId: number;
  readonly account: { readonly type: string; readonly address: string };
  readonly transactionRequests: readonly TransactionRequest[];
  readonly stepCount: number;
  readonly executedSteps: number;
  readonly warnings?: readonly string[];
  readonly progress?: Readonly<{ prepared: number; awaitingWallet: number; submitted: number; confirmed: number; skipped: number; failed: number }>;
  readonly reasonCode: string | null;
  readonly simulation: SimulationSummary | null;
  readonly plan: StepPlan | null;
  /** Unix milliseconds. Only matters while awaiting approval. */
  readonly expiresAt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export type StepStatus = 'prepared' | 'awaiting_wallet' | 'skipped' | 'submitted' | 'confirmed' | 'reverted' | 'mismatch' | 'failed';

export interface StepRecord {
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

export type ApiResult =
  | { readonly ok: true; readonly ticket: Ticket; readonly steps: readonly StepRecord[]; readonly claimId?: string }
  | { readonly ok: false; readonly code: string; readonly retryable: boolean; readonly ticket?: Ticket; readonly blockingTicket?: { readonly ticketId: string; readonly stepIndex: number } };
