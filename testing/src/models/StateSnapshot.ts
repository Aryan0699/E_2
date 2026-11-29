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
  }[];
  chatSessions: {
    id: string;
    messageCount: number;
  }[];
}
