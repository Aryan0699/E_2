import { request } from "./apiClient";
import type { TicketStatus } from "../features/execution/types";

/** One step the user's wallet sent (core: transaction-history.repository TransactionStep). */
export interface TransactionStep {
  readonly stepIndex: number;
  readonly txHash: string | null;
  readonly status: import('../features/execution/types').StepStatus;
  readonly blockNumber: string | null;
  readonly reasonCode: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** One execution ticket and its transactions, newest first (GET /chat/transactions). */
export interface TransactionRecord {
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
  /** Short label written by the assistant ("Send 0.05 ETH to alice"); null for older transactions. */
  readonly title?: string | null;
  readonly assets?: readonly string[];
  readonly steps: readonly TransactionStep[];
}

/** A prepared-only (dry-run) request: simulated and reviewed, never proposed or sent (GET /chat/simulations). */
export interface PreparedRecord {
  readonly simulationId: string;
  readonly chatId: string;
  readonly walletAddress: string;
  readonly chainId: number;
  readonly status: string;
  readonly reasonCode: string | null;
  readonly items: readonly { readonly position: number; readonly to: string; readonly value: string; readonly data: string }[];
  readonly gasCost: string | null;
  readonly maxGasCost: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface TokenApproval {
  readonly token: `0x${string}`;
  readonly spender: `0x${string}`;
  readonly chainId: number;
  readonly allowance: string | null;
  readonly symbol: string | null;
  readonly decimals: number | null;
}

/** Daily totals of confirmed transactions for one month (GET /chat/transactions/stats/month). Amounts are wei strings. */
export interface MonthStats {
  readonly year: number;
  readonly month: number;
  readonly timezone: string;
  readonly chainId: number;
  readonly days: readonly {
    readonly date: string;
    readonly count: number;
    readonly sentWei: string;
    readonly estimatedGasWei: string | null;
    readonly cumulativeSentWei: string;
  }[];
  readonly total: { readonly count: number; readonly sentWei: string; readonly estimatedGasWei: string | null };
  readonly available: { readonly first: string | null; readonly last: string | null };
  readonly hasPrev: boolean;
  readonly hasNext: boolean;
}

/** One value transfer inside a ticket step; a contract call cannot prove its internal transfers. */
export interface FlowEdge {
  readonly stepIndex: number;
  readonly kind: "native_transfer" | "token_transfer" | "contract_call";
  readonly from: string;
  readonly to: string;
  readonly amount: string | null;
  readonly tokenAddress: string | null;
}

/** Where a ticket's value went, step by step (GET /chat/transactions/:ticketId/flow). */
export interface TransactionFlow {
  readonly ticketId: string;
  readonly chainId: number;
  readonly account: { readonly type: string; readonly address: string };
  readonly nodes: readonly string[];
  readonly steps: readonly {
    readonly stepIndex: number;
    readonly kind: string;
    readonly status: import("../features/execution/types").StepStatus;
    readonly txHash: string | null;
    readonly estimatedGasWei: string | null;
    readonly edges: readonly FlowEdge[];
  }[];
}

export interface Holding {
  readonly symbol: string; readonly name: string; readonly address: string | null; readonly decimals: number;
  readonly balance: string; readonly formatted: string; readonly usdPrice: number | null; readonly usdValue: number | null;
}
export interface Portfolio {
  readonly chainId: number; readonly address: string; readonly holdings: readonly Holding[];
  readonly totalUsd: number | null; readonly priceNote: string | null;
}

export const transactionsService = {
  /** The signed-in wallet's holdings with USD values (GET /wallet/portfolio). */
  portfolio: async (): Promise<Portfolio> => request('/wallet/portfolio'),
  approvals: async (): Promise<{ approvals: TokenApproval[]; account: string; chainId: number }> => request('/chat/transactions/approvals'),
  monthStats: async (year: number, month: number): Promise<MonthStats> => {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
    return request(`/chat/transactions/stats/month?${new URLSearchParams({ year: String(year), month: String(month), tz })}`);
  },
  /** The advanced-mode steps of the chat turn that created this ticket; empty if advanced mode was off. */
  trace: async (ticketId: string): Promise<import("../features/chat/backend").TraceEvent[]> =>
    (await request<{ events: import("../features/chat/backend").TraceEvent[] }>(`/chat/transactions/${encodeURIComponent(ticketId)}/trace`)).events,
  flow: async (ticketId: string): Promise<TransactionFlow> =>
    request(`/chat/transactions/${encodeURIComponent(ticketId)}/flow`),
  /** Deletes one finished transaction's records (204). 409 while it is still in progress. */
  remove: async (ticketId: string): Promise<void> => {
    await request(`/chat/transactions/${encodeURIComponent(ticketId)}`, "DELETE");
  },
  prepared: async (): Promise<PreparedRecord[]> =>
    (await request<{ prepared: PreparedRecord[] }>("/chat/simulations")).prepared,
  list: async (limit = 50): Promise<TransactionRecord[]> =>
    (await request<{ transactions: TransactionRecord[] }>(`/chat/transactions?limit=${limit}`)).transactions,
};
