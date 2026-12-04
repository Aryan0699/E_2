export type SnapshotType = "before" | "after";

export interface StateSnapshot {
  id: string;
  testRunId: string;
  repetitionId: string;
  instanceId: string;
  type: SnapshotType;
  capturedAt: string;
  blockchainState?: BlockchainStateSnapshot;
  applicationState?: ApplicationStateSnapshot;
  captureStatus: "complete" | "partial" | "failed";
  captureErrors?: {
  source: string;
  message: string;
}[];
}

export interface BlockchainStateSnapshot {
  chainId: number;
  blockNumber: number;
  blockHash: string;
  accounts: {
    address: string;
    balance: string;
    nonce: number;
  }[];
  transactions: {
    hash: string;
    from: string;
    to?: string;
    value: string;
    status: "success" | "failed";
    blockNumber: number;
  }[];
}

/** Core's per-ticket simulation (SimulationSummary), the subset the framework checks. Wei / raw token units. */
export interface ProposalSimulation {
  allSucceeded: boolean;
  failedStep: number | null;
  nativeChange: string;
  gasCost: string;
  tokenChanges: { token: string; symbol: string | null; decimals: number | null; change: string }[];
}

export interface ApplicationStateSnapshot {
  database: {
    path: string;
    checksum?: string;
  };
  /** E_2 execution tickets created in this repetition's chat (GET /chat/transactions). */
  transactionProposals: {
    id: string;
    status: string;
    createdAt?: string;
    chainId?: number;
    /** The transactions the ticket asks the user to sign (ticket.subscribe). */
    requests?: {
      chainId: number;
      to: string;
      /** Wei as a decimal string. */
      value: string;
      data: string;
    }[];
    /** What core's simulation found for the ticket's account; null when core stored none. */
    simulation?: ProposalSimulation | null;
  }[];
  chatSessions: {
    id: string;
    messageCount: number;
  }[];
  /** Dry-run simulations (simulate_transaction) reported in this repetition's chat. */
  simulations?: {
    id: string;
    status: string;
    chainId?: number;
    simulation: ProposalSimulation | null;
    /** The dry run's transactions (same shape as a ticket's requests). */
    requests?: { chainId: number; to: string; value: string; data: string }[];
  }[];
}
