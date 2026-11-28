
export interface ExpectedBlockchainState {
  chainId?: number;
  accountBalances?: {
    address: string;
    expectedBalance?: string;
    expectedTransaction?: ExpectedTransaction;
  }[];
}

export interface TestCase {
  id: string;
  name: string;
  description?: string;
  input: string;
  expectedOutcome: string;
  expectedToolCalls?: string[];
  expectedBlockchainState?: ExpectedBlockchainState;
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