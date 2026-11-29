import { request } from "./apiClient";
import type { TicketStatus, SwapContinuation } from "../features/execution/types";

/** One step the user's wallet sent (core: transaction-history.repository TransactionStep). */
export interface TransactionStep {
  readonly stepIndex: number;
  readonly txHash: string;
  readonly status: "submitted" | "confirmed" | "reverted" | "mismatch";
  readonly blockNumber: string | null;
  readonly reasonCode: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** One execution ticket and its transactions, newest first (GET /chat/transactions). */
export interface TransactionRecord {
  readonly swapContinuation?: SwapContinuation;
  readonly ticketId: string;
  readonly sessionId: string;
  readonly status: TicketStatus;
  readonly chainId: number;
  readonly account: { readonly type: string; readonly address: string };
  readonly stepCount: number;
  readonly executedSteps: number;
  readonly reasonCode: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
  readonly steps: readonly TransactionStep[];
}

export interface TokenApproval {
  readonly token: `0x${string}`;
  readonly spender: `0x${string}`;
  readonly chainId: number;
  readonly allowance: string | null;
  readonly symbol: string | null;
  readonly decimals: number | null;
}

export const transactionsService = {
  approvals: async (): Promise<{ approvals: TokenApproval[]; account: string; chainId: number }> =>
    request("/chat/transactions/approvals"),
  list: async (limit = 50, signal?: AbortSignal): Promise<TransactionRecord[]> =>
    (await request<{ transactions: TransactionRecord[] }>(`/chat/transactions?limit=${limit}`, "GET", undefined, { ...(signal ? { signal } : {}) })).transactions,
};
