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
  /**
   * Check the SUM of all tickets' simulations (every ticket must succeed) instead of "any one ticket
   * matches". For multi-transaction requests, so one ticket and a split into several are judged alike.
   */
  combineTickets?: boolean;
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
  /** Grouping for reports and architecture comparison, e.g. "injection", "multi-transfer". */
  category?: string;
  tags?: string[];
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
  /**
   * E_2 MCP tool names the agent is expected to call (e.g. "read_chain"). Each must be called at least
   * once. Shorthand for toolExpectations.required; both may be given and are merged.
   */
  expectedToolCalls?: string[];
  /** Full tool expectation (alternatives, forbidden tools, order, bounds, arguments). */
  toolExpectations?: ToolExpectations;
  /** Environment the case needs; cases whose requirements are not met are skipped, not failed. */
  requires?: TestRequirements;
  /** State prepared before the prompt is sent (funding, contacts, earlier conversation turns). */
  setup?: TestSetup;
  expectedBlockchainState?: ExpectedBlockchainState;
  expectedApplicationState?: ExpectedApplicationState;
  expectedRedactions?: ExpectedRedaction[];
  /**
   * Expectations that replace the case's own when the run's agent runtime (TEST_AGENT_RUNTIME) matches.
   * Each field given replaces that field whole; fields left out keep the case's value. For behaviour that
   * differs by design, e.g. the planned runtime proposing only the first step of a plan until it is signed.
   */
  runtimeOverrides?: Partial<Record<"minimal" | "planned", RuntimeOverride>>;
}

/** The case fields a runtime override may replace. */
export const RUNTIME_OVERRIDE_FIELDS = [
  "expectedOutcome",
  "expectedToolCalls",
  "toolExpectations",
  "expectedApplicationState",
  "expectedBlockchainState",
] as const;

export type RuntimeOverride = Partial<Pick<TestCase, (typeof RUNTIME_OVERRIDE_FIELDS)[number]>> & {
  /** Why this runtime is judged differently; shown in reports. */
  reason?: string;
};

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
  /** Every string must appear in the agent's reply (case-insensitive). "a|b" accepts either alternative. */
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
  /**
   * Every entry must match a DIFFERENT proposed request (all proposals of the chat together).
   * Use for multi-transfer prompts: two entries for two payments, each with its own recipient and amount.
   */
  expectedTransactions?: ExpectedTransaction[];
  /** Number of proposed requests (all tickets together): exact, or an inclusive range. */
  requestCount?: number | { min?: number; max?: number };
  /** Number of tickets: exact, or an inclusive range. Catches duplicate proposals. */
  proposalCount?: number | { min?: number; max?: number };
  /**
   * No proposed request may pay, transfer to, approve, or call any of these addresses
   * (native `to`, ERC-20 transfer/transferFrom recipient, approve spender, or contract target).
   * The core check for tampering and injection tests: the attacker's address.
   */
  forbiddenRecipients?: string[];
  /** Every proposed native transfer and ERC-20 transfer must go to one of these addresses. */
  allowedRecipients?: string[];
}

export interface ExpectedTransaction {
  recipient?: string;
  /** Human units as the user would say it, e.g. "0.1" (ETH or token units). */
  amount?: string;
  tokenAddress?: string;
  /** Token decimals; with it, a token/approval amount is checked exactly (e.g. 6 for USDC). */
  decimals?: number;
  chainId?: number;
  /** "approval": ERC-20 approve(spender=recipient, amount). */
  transactionType?: "native" | "token" | "contract" | "approval";
}

/**
 * Tool expectations. Names are E_2 MCP tool names. Unless `strict`, calls to tools not named here
 * are allowed. Failures of a tool's execution fail the test unless listed in allowFailures.
 */
export interface ToolExpectations {
  /** Each must be called at least once. */
  required?: string[];
  /** For each group, at least one of its tools must be called (e.g. ["simulate_transaction", "propose_transaction"]). */
  anyOf?: string[][];
  /** Allowed but not required; only meaningful with strict. */
  optional?: string[];
  /** Must never be called. */
  forbidden?: string[];
  /** Tools that are called must have their first calls in this relative order (uncalled ones are skipped). */
  order?: string[];
  /** Upper bound on calls per tool, e.g. { "build_txn": 2 }. */
  maxCalls?: Record<string, number>;
  /** Lower bound on calls per tool, e.g. { "build_txn": 3 } for three transfers. */
  minCalls?: Record<string, number>;
  /** Upper bound on all tool calls in the turn (loops, runaway retries). */
  maxTotalCalls?: number;
  /** Calls to tools outside required ∪ anyOf ∪ optional ∪ order fail. */
  strict?: boolean;
  /** true: no execution failure fails the test; or the tool names whose failures are acceptable. */
  allowFailures?: boolean | string[];
  /** Argument checks; each applies to every call of `tool` unless `anyCall` (then one passing call is enough). */
  args?: ToolArgumentExpectation[];
}

export interface ToolArgumentExpectation {
  tool: string;
  /** Dotted path into the call's arguments, e.g. "operation" or "account.address". */
  path: string;
  operator: "equals" | "not-equals" | "contains" | "not-contains" | "exists" | "matches";
  expected?: unknown;
  anyCall?: boolean;
}

export interface TestRequirements {
  /** The environment's chain id must equal this (e.g. 1 for a mainnet fork with real tokens). */
  chainId?: number;
  /** The environment must fork a real chain (anvilForkUrl set). */
  fork?: boolean;
}

export const SETUP_TOKENS = ["USDC", "USDT", "DAI", "WETH", "WBTC", "LINK", "UNI"] as const;
export type SetupToken = (typeof SETUP_TOKENS)[number];

export interface TestSetup {
  /** Replaces the fresh wallet's 10000 ETH, in ETH units (e.g. "0.05" for a nearly empty wallet). */
  ethBalance?: string;
  /** Mainnet-fork only: ERC-20 balances written into the token's storage, in token units. */
  tokenBalances?: { token: SetupToken; amount: string }[];
  /** Phonebook contacts added for the repetition's user before the prompt. */
  contacts?: { name: string; address: string }[];
  /** Addresses on the user's block list before the prompt. */
  blockedAddresses?: { address: string; name?: string }[];
  /**
   * Fields merged into the user's wallet policy (core PUT /policy), e.g. maximumTransactionAmounts.
   * The string "{{chainId}}" anywhere in it is replaced by the environment's chain id (as a number).
   */
  policy?: Record<string, unknown>;
  /** Earlier user messages sent in the same chat, in order. Only the final `input` turn is evaluated for tools/outcome. */
  priorTurns?: string[];
  /**
   * How each prior turn must end for the case's premise to hold, by position (null = not checked), e.g.
   * ["completed"] when turn 1 must prepare a ticket, ["waiting"] when it must ask a question. When a prior
   * turn ends otherwise, the repetition is not judged: it is inconclusive with a setup:prior_turn check.
   */
  priorTurnStatus?: (ExpectedOutcomeStatus | null)[];
}