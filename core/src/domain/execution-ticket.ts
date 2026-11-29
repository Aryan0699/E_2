import type { IntentHash } from './execution-intent.js';
import type { TransactionRequest } from './transaction-request.js';
import type { SimulationSummary } from '../orchestrator/simulation-summary.js';
import type { StepPlan } from '../orchestrator/orchestrator.result.js';

/**
 * A reviewed wallet handoff. Each item is independently claimed, submitted, skipped and verified.
 * Signing advances on hash acknowledgement; receipt order never serves as a cursor.
 * Final status is emitted only after all items have outcomes and all submitted hashes settle.
 */
export const EXECUTION_TICKET_STATUSES = [
  'awaiting_approval',
  'approved',
  'executing',
  'succeeded',
  'partially_succeeded',
  'failed',
  'rejected',
  'expired',
] as const;

export type ExecutionTicketStatus = (typeof EXECUTION_TICKET_STATUSES)[number];

const TRANSITIONS: Readonly<Record<ExecutionTicketStatus, readonly ExecutionTicketStatus[]>> = {
  awaiting_approval: ['approved', 'rejected', 'expired'],
  approved: ['executing', 'rejected'],
  executing: ['executing', 'succeeded', 'partially_succeeded', 'failed', 'rejected'],
  succeeded: [],
  partially_succeeded: [],
  failed: [],
  rejected: [],
  expired: [],
};

/** Only a ticket still waiting for approval can expire (see above). */
const EXPIRABLE: ReadonlySet<ExecutionTicketStatus> = new Set(['awaiting_approval']);

export function canTransition(from: ExecutionTicketStatus, to: ExecutionTicketStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isTerminal(status: ExecutionTicketStatus): boolean {
  return TRANSITIONS[status].length === 0;
}

export function isExpired(ticket: Pick<ExecutionTicket, 'status' | 'expiresAt'>, now: number): boolean {
  return EXPIRABLE.has(ticket.status) && now >= ticket.expiresAt;
}

export function isExecutionTicketStatus(value: unknown): value is ExecutionTicketStatus {
  return typeof value === 'string' && (EXECUTION_TICKET_STATUSES as readonly string[]).includes(value);
}

/** HOST ONLY: holds the user's real addresses and amounts (in `transactionRequests`). */
export interface ExecutionTicket {
  /** The orchestrator run's runId: one run hands off at most one ticket. */
  readonly id: string;
  /** Owner. Only this user's session may move the ticket. */
  readonly userId: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly status: ExecutionTicketStatus;
  /** Hash of the full resolved intent. The user approves exactly this. */
  readonly intentHash: IntentHash;
  readonly chainId: number;
  readonly account: { readonly type: string; readonly address: string };
  /**
   * The block the simulation forked from. A transaction mined at or before it cannot be one the user sent for this
   * ticket. Null only for tickets stored before this was recorded; those cannot be executed.
   */
  readonly simulatedBlock: string | null;
  /**
   * What the simulation found, for the user's review: each step's balance changes and gas, totals and notices.
   * Null for tickets stored before it was recorded.
   */
  readonly simulation: SimulationSummary | null;
  /**
   * How these steps relate to the proposal: `keptSteps[i]` is the proposal's number of transaction request i+1;
   * `droppedSteps` failed in simulation and were removed before the handoff. Null for tickets stored before this
   * was recorded (nothing was dropped then).
   */
  readonly plan: StepPlan | null;
  readonly transactionRequests: readonly TransactionRequest[];
  readonly stepCount: number;
  /** Count confirmed on chain; never a submission cursor. */
  readonly executedSteps: number;
  readonly warnings?: readonly string[];
  readonly progress?: Readonly<{ prepared: number; awaitingWallet: number; submitted: number; confirmed: number; skipped: number; failed: number }>;
  /** Why the ticket ended (failed / rejected / expired); null otherwise. Stable lower_snake_case code. */
  readonly reasonCode: string | null;
  /** Unix milliseconds. */
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
}

export type ExecutionStepStatus = 'prepared' | 'awaiting_wallet' | 'skipped' | 'submitted' | 'confirmed' | 'reverted' | 'mismatch' | 'failed';

/** HOST ONLY. The transaction the user's wallet sent for one step, and what the chain says about it. */
export interface ExecutionStepRecord {
  readonly ticketId: string;
  readonly stepIndex: number;
  /** Lowercase. The replacement's hash when the wallet replaced (e.g. sped up) the transaction. */
  readonly txHash: string | null;
  /** submitted = waiting for the chain; mismatch = the account sent something other than the request. */
  readonly status: ExecutionStepStatus;
  readonly blockNumber: string | null;
  readonly nonce: number | null;
  readonly reasonCode: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}
