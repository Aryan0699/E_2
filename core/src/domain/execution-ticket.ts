import type { IntentHash } from './execution-intent.js';
import type { TransactionRequest } from './transaction-request.js';

/**
 * An execution ticket is the checked request waiting for the user's own wallet: created when prepare() ends with
 * `awaiting_signature`, then moved forward only by the user (approve, sign, reject) and by on-chain verification.
 *
 *   awaiting_approval ──approve──► approved ──first tx submitted──► executing ──all confirmed──► succeeded
 *          │                          │                                 │
 *          ├──reject──► rejected ◄────┤◄──────────wallet reject─────────┤
 *          │                          │                                 └──mismatch / revert──► failed
 *          └──────past expiresAt──────┴──► expired
 *
 * A ticket expires only before anything is sent: once a transaction may be on chain the ticket stays open until
 * verification settles it, because mined steps cannot be undone.
 */
export const EXECUTION_TICKET_STATUSES = [
  'awaiting_approval',
  'approved',
  'executing',
  'succeeded',
  'failed',
  'rejected',
  'expired',
] as const;

export type ExecutionTicketStatus = (typeof EXECUTION_TICKET_STATUSES)[number];

const TRANSITIONS: Readonly<Record<ExecutionTicketStatus, readonly ExecutionTicketStatus[]>> = {
  awaiting_approval: ['approved', 'rejected', 'expired'],
  approved: ['executing', 'rejected', 'expired'],
  executing: ['executing', 'succeeded', 'failed', 'rejected'],
  succeeded: [],
  failed: [],
  rejected: [],
  expired: [],
};

/** Statuses in which nothing has been sent yet, so the ticket can still expire. */
const EXPIRABLE: ReadonlySet<ExecutionTicketStatus> = new Set(['awaiting_approval', 'approved']);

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
  readonly transactionRequests: readonly TransactionRequest[];
  readonly stepCount: number;
  /** Steps confirmed on chain so far. */
  readonly executedSteps: number;
  /** Why the ticket ended (failed / rejected / expired); null otherwise. Stable lower_snake_case code. */
  readonly reasonCode: string | null;
  /** Unix milliseconds. */
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
}
