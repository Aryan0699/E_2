import { request } from "./apiClient";

/** One limit on one chain; asset is "native" or an ERC-20 token address. Amounts are base units (wei). */
export interface AssetLimit {
  readonly chainId: number;
  readonly asset: string;
  readonly amount: string;
}

export interface CustomChain {
  readonly name: string;
  readonly chainId: number;
}

/** The signed-in wallet's policy (GET /policy); null until one is saved. */
export interface WalletPolicy {
  readonly version: "1";
  readonly supportedOperations: readonly string[];
  readonly allowedChains: readonly number[];
  readonly customChains?: readonly CustomChain[];
  readonly maximumTransactionAmounts: readonly AssetLimit[];
  readonly maximumPromptAmounts?: readonly AssetLimit[];
  readonly maximumGasCosts: readonly { readonly chainId: number; readonly amount: string }[];
  readonly dailySpendingLimits: readonly AssetLimit[];
  readonly monthlySpendingLimits?: readonly AssetLimit[];
}

/** Limits shared by all of the user's wallets (GET /policy/across-wallets); null until saved. */
export interface AcrossWalletLimits {
  readonly version: "1";
  readonly dailyTransLimitAcrossWallets: readonly AssetLimit[];
  readonly monthlyTransLimitAcrossWallets: readonly AssetLimit[];
}

export const policyService = {
  unlock: async (password: string): Promise<number> =>
    (await request<{ expiresAt: number }>("/policy/unlock", "POST", { password })).expiresAt,
  get: async (): Promise<WalletPolicy | null> => (await request<{ policy: WalletPolicy | null }>("/policy")).policy,
  update: async (changes: Partial<Omit<WalletPolicy, 'version'>>): Promise<WalletPolicy> =>
    (await request<{ success: true; policy: WalletPolicy }>("/policy", "PUT", changes)).policy,
  acrossWallets: async (): Promise<AcrossWalletLimits | null> =>
    (await request<{ limits: AcrossWalletLimits | null }>("/policy/across-wallets")).limits,
  updateAcrossWallets: async (changes: Partial<Omit<AcrossWalletLimits, 'version'>>): Promise<AcrossWalletLimits> =>
    (await request<{ success: true; limits: AcrossWalletLimits }>("/policy/across-wallets", "PUT", changes)).limits,
};
