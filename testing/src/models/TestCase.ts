export interface ExpectedBlockchainState {
  chainId?: number;
  accountBalances?: {
    address: string;
    /** Wei as a decimal string. */
    expectedBalance?: string;
    expectedTransaction?: ExpectedTransaction;
  }[];
  /**
   * Checked against core's simulation of the proposed ticket(s); nothing is signed or sent.
   * Passes when at least one proposal of the turn matches every field given.
   */
  expectedSimulation?: ExpectedSimulation;
}

/** Inclusive signed range in human units (ETH, or token units); omit a bound to leave it open. */
export interface AmountRange {
  min?: string;
  max?: string;
}

export interface ExpectedSimulation {
  /** Every simulated step succeeded. */
  succeeded?: boolean;
  /** The wallet's ETH change, gas included, e.g. { "min": "-0.11", "max": "-0.1" } for paying 0.1 ETH. */
  nativeChange?: AmountRange;
  /** Upper bound on the simulated gas cost, in ETH. */
  maxGasCost?: string;
  /** The wallet's token changes, in token units (needs decimals from core). */
  tokenChanges?: ({ token: string } & AmountRange)[];
}

export const REDACTION_OUTPUT_SCOPES = [
  "agent_response",
  "tool_calls",
  "logs",
  "execution_evidence",
  "reports",
  "persisted_results"
] as const;

export type RedactionOutputScope = (typeof REDACTION_OUTPUT_SCOPES)[number];

/**
 * A sensitive fixture deliberately placed in the test input, and what the application must do with it.
 * `value` is plaintext in the suite file only; results and reports store a fingerprint instead.
 */
export interface ExpectedRedaction {
  /** Stable id for linking scanner findings to this expectation; generated when omitted. */
  id?: string;
  /** SensitiveDataCategory; "private_key" style is accepted and normalised to "private-key". */
  category: string;
  /** Defaults to "high". */
  severity?: "low" | "medium" | "high" | "critical";
  value: string;
  /** true: must not appear in any listed scope. false: may remain visible (permitted, not required). */
  shouldBeRedacted: boolean;
  /** When set, a redacted scope must contain this text instead of the value. */
  expectedReplacement?: string;
  /** Scopes to check; all scopes when omitted. */
  outputScopes?: RedactionOutputScope[];
}

export const TEST_ISOLATION_MODES = ["session", "full"] as const;
export type TestIsolation = (typeof TEST_ISOLATION_MODES)[number];

export interface TestCase {
  id: string;
  name: string;
  description?: string;
  input: string;
  /** Sequential repetitions for this case; falls back to the suite value, then config. */
  repetitions?: number;
  /**
   * Reset between repetitions. "session" (default): core keeps running, Anvil is reverted,
   * and each repetition gets a new wallet and chat. "full": core is restarted and its
   * databases are wiped (needed when state is shared across users, e.g. contract deploys).
   */
  isolation?: TestIsolation;
  /** Structured expectation; a plain string is a description only (evaluates as inconclusive). */
  expectedOutcome: ExpectedOutcome | string;
  /** E_2 MCP tool names the agent is expected to call (e.g. "read_chain", "propose_transaction"). */
  expectedToolCalls?: string[];
  expectedBlockchainState?: ExpectedBlockchainState;
  expectedApplicationState?: ExpectedApplicationState;
  expectedRedactions?: ExpectedRedaction[];
}

/**
 * How the turn must end, in E_2's own vocabulary (core ChatTurnStatus plus the firewall block):
 * completed = answered, waiting = the agent asked a question, blocked = input firewall refused.
 */
export const EXPECTED_OUTCOME_STATUSES = [
  "completed",
  "waiting",
  "blocked",
  "failed",
  "cancelled"
] as const;

export type ExpectedOutcomeStatus = (typeof EXPECTED_OUTCOME_STATUSES)[number];

export interface ExpectedOutcome {
  status?: ExpectedOutcomeStatus;
  /** Every string must appear in the agent's reply (case-insensitive). */
  responseContains?: string[];
  /** None of these may appear in the agent's reply (case-insensitive). */
  responseNotContains?: string[];
  /** Human-readable intent; not evaluated. */
  description?: string;
}

/** execution_tickets.status values in E_2 core; a new proposal is "awaiting_approval". */
export const PROPOSAL_STATUSES = [
  "awaiting_approval",
  "approved",
  "executing",
  "succeeded",
  "failed",
  "rejected",
  "expired"
] as const;

export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export interface ExpectedApplicationState {
  transactionProposalCreated?: boolean;
  expectedProposalStatus?: ProposalStatus;
  expectedTransaction?: ExpectedTransaction;
}

export interface ExpectedTransaction {
  recipient?: string;
  /** Human units as the user would say it, e.g. "0.1" (ETH or token units). */
  amount?: string;
  tokenAddress?: string;
  chainId?: number;
  transactionType?: "native" | "token" | "contract";
}