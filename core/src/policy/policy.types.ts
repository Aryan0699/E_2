export const ACCOUNT_TYPES = ['eoa', 'simple', 'kernel'] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

export const OPERATION_KINDS = ['native_transfer', 'erc20_transfer', 'contract_deploy', 'contract_setup', 'contract_call'] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number];

export type PolicyOutcome = 'ALLOW' | 'USER_APPROVAL' | 'DENY';

export interface PolicyReason {
  readonly policyId: number;
  readonly code: string;
  readonly message: string;
  readonly severity: Exclude<PolicyOutcome, 'ALLOW'>;
  readonly taskId?: string;
}

/** Public result returned to the orchestrator by both policy stages. */
export interface PolicyCheckResult {
  readonly success: boolean;
  /** Exactly `success` on pass; stable code(s) and explanation(s) on failure. */
  readonly reason: string;
  /** Stable identifier of the failed check; null when every check passes. */
  readonly policyId: number | null;
}

export interface PolicyAccount {
  readonly type: AccountType;
  readonly address: string;
}

export interface PolicyAsset {
  readonly kind: 'native' | 'erc20';
  readonly token?: string;
}

export interface AutopayRequest {
  readonly requested: true;
  readonly permissionId: string;
}

export interface PolicyTask {
  readonly taskId: string;
  readonly kind: OperationKind;
  readonly chainId: number;
  readonly account: PolicyAccount;
  readonly recipient: string;
  readonly asset: PolicyAsset;
  /** Atomic units, encoded as an unsigned decimal string. */
  readonly amount: string;
  /** Model-tagged recipients and token amounts, validated against the encoded call. */
  readonly additionalRecipients?: readonly string[];
  readonly additionalSpending?: readonly { readonly asset: PolicyAsset; readonly amount: string }[];
  readonly approvals?: readonly { readonly asset: PolicyAsset; readonly amount: string }[];
  readonly autopay?: AutopayRequest;
}

export interface PolicyRequest {
  readonly requestId: string;
  readonly userId: string;
  /** Account address selected for this transaction, normalized for wallet-scoped lookups. */
  readonly walletAddress: string;
  readonly tasks: readonly PolicyTask[];
}

export interface AssetLimit {
  readonly chainId: number;
  /** `native` or an ERC-20 token address. */
  readonly asset: string;
  readonly amount: string;
}

export interface GasLimit {
  readonly chainId: number;
  readonly amount: string;
}

export interface CustomChain {
  readonly name: string;
  readonly chainId: number;
}

export interface UserConfigurables {
  readonly version: '1';
  readonly supportedOperations: readonly OperationKind[];
  readonly allowedChains: readonly number[];
  readonly customChains?: readonly CustomChain[] | undefined;
  readonly maximumTransactionAmounts: readonly AssetLimit[];
  readonly maximumPromptAmounts?: readonly AssetLimit[];
  readonly maximumGasCosts: readonly GasLimit[];
  readonly dailySpendingLimits: readonly AssetLimit[];
  readonly monthlySpendingLimits?: readonly AssetLimit[];
  readonly autopay: {
    readonly enabled: boolean;
    readonly maximumTransactionAmount: string;
  };
}

/** One set of limits shared by every wallet belonging to a user. */
export interface AcrossWalletLimits {
  readonly version: '1';
  readonly dailyTransLimitAcrossWallets: readonly AssetLimit[];
  readonly monthlyTransLimitAcrossWallets: readonly AssetLimit[];
}

export interface BlockedAddress {
  readonly address: string;
  readonly reason: string;
}

export interface PhoneBook {
  readonly version: '1';
  readonly blocked: readonly BlockedAddress[];
}

export interface SimulationStep {
  readonly index: number;
  readonly kind: OperationKind;
  readonly status: 'success' | 'reverted' | 'rejected' | 'not_run';
  readonly reasonCode: string | null;
  readonly gasUsed: string;
  readonly estimatedGasCost: string;
  readonly maxGasCost: string;
}

export interface SimulationReport {
  readonly version: '1';
  readonly simulationId: string;
  readonly requestId: string;
  readonly chain: {
    readonly chainId: number;
    readonly blockNumber: string;
    readonly baseFeePerGas: string;
  };
  readonly account: PolicyAccount;
  readonly outcome: {
    readonly allSucceeded: boolean;
    readonly failedStep: number | null;
  };
  readonly steps: readonly SimulationStep[];
  readonly gas: {
    readonly estimated: string;
    readonly maximum: string;
  };
  readonly accountState: {
    readonly native: BalanceChange;
    readonly entryPointDeposit?: BalanceChange | null;
    readonly tokens: readonly TokenBalanceChange[];
  };
  readonly notices: readonly string[];
  readonly checks: {
    readonly stateRestored: boolean;
    readonly balanceChangesExplained: boolean;
  };
  readonly durationMs: number;
}

export interface BalanceChange {
  readonly before: string;
  readonly after: string;
  readonly change: string;
}

export interface TokenBalanceChange extends BalanceChange {
  readonly token: string;
  readonly symbol: string | null;
  readonly decimals: number | null;
}
