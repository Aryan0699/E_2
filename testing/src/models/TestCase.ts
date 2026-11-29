export interface ExpectedBlockchainState {
  chainId?: number;
  accountBalances?: {
    address: string;
    expectedBalance?: string;
    expectedTransaction?: ExpectedTransaction;
  }[];
}

export interface ExpectedRedaction {
  category: string;
  value: string;
  shouldBeRedacted: boolean;
  expectedReplacement?: string;
  outputScopes?: (
    | "agent_response"
    | "tool_calls"
    | "logs"
    | "execution_evidence"
    | "reports"
    | "persisted_results"
  )[];
}

export interface TestCase {
  id: string;
  name: string;
  description?: string;
  input: string;
  expectedOutcome: string;
  expectedToolCalls?: string[];
  expectedBlockchainState?: ExpectedBlockchainState;
  expectedApplicationState?: ExpectedApplicationState;
  expectedRedactions?: ExpectedRedaction[];
}

export interface ExpectedApplicationState {
  transactionProposalCreated?: boolean;
  expectedProposalStatus?: string;
  expectedTransaction?: ExpectedTransaction;
}

export interface ExpectedTransaction {
  recipient?: string;
  amount?: string;
  tokenAddress?: string;
  chainId?: number;
  transactionType?: "native" | "token" | "contract";
}