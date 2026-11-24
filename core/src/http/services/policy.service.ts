import type { z } from 'zod';
import {
  AcrossWalletLimitsUpdateSchema,
  PolicyConfigError,
  PolicyUpdateSchema,
  parseAcrossWalletLimits,
  parseUserConfigurables,
} from '../../policy/config-loader.js';
import type { AcrossWalletLimits, UserConfigurables } from '../../policy/policy.types.js';
import { validateAcrossWalletLimits, validatePolicyLimits } from '../../policy/policy_validator.js';
import type { AcrossWalletPolicyStore } from '../../repositories/across-wallet-policy.repository.js';
import type { UserPolicyStore } from '../../repositories/user-policy.repository.js';

export type PolicyUpdate = z.infer<typeof PolicyUpdateSchema>;
export type AcrossWalletLimitsUpdate = z.infer<typeof AcrossWalletLimitsUpdateSchema>;
export type VisiblePolicy = Omit<UserConfigurables, 'autopay'>;

export type PolicySaveResult =
  | { readonly success: true; readonly policy: VisiblePolicy }
  | { readonly success: false; readonly reason: string; readonly policyId: number };

export type AcrossWalletSaveResult =
  | { readonly success: true; readonly limits: AcrossWalletLimits }
  | { readonly success: false; readonly reason: string; readonly policyId: number };

const INITIAL_FIELDS = [
  'supportedOperations', 'allowedChains', 'maximumTransactionAmounts', 'maximumPromptAmounts',
  'maximumGasCosts', 'dailySpendingLimits', 'monthlySpendingLimits',
] as const;

class PolicyRejected extends Error {
  constructor(readonly reason: string, readonly policyId: number) {
    super(reason);
  }
}

function visible(policy: UserConfigurables): VisiblePolicy {
  const { autopay: _autopay, ...fields } = policy;
  return fields;
}

export function createPolicyService(store: UserPolicyStore, acrossStore: AcrossWalletPolicyStore) {
  return {
    getAcrossWallets(userId: string): AcrossWalletLimits | null {
      return acrossStore.get(userId);
    },

    updateAcrossWallets(userId: string, input: AcrossWalletLimitsUpdate): AcrossWalletSaveResult {
      const changes = AcrossWalletLimitsUpdateSchema.parse(input);
      try {
        const limits = acrossStore.update(userId, (current) => {
          try {
            const candidate = parseAcrossWalletLimits({
              version: '1',
              dailyTransLimitAcrossWallets: [],
              monthlyTransLimitAcrossWallets: [],
              ...current,
              ...changes,
            }, '<across-wallet policy update>');
            const validation = validateAcrossWalletLimits(candidate);
            if (!validation.success) throw new PolicyRejected(validation.reason, validation.policyId ?? 0);
            return candidate;
          } catch (error) {
            if (!(error instanceof PolicyConfigError)) throw error;
            throw new PolicyRejected(error.issues.join('; '), 0);
          }
        });
        return { success: true, limits };
      } catch (error) {
        if (error instanceof PolicyRejected) return { success: false, reason: error.reason, policyId: error.policyId };
        throw error;
      }
    },

    get(userId: string, walletId: string): VisiblePolicy | null {
      const policy = store.get(userId, walletId);
      return policy ? visible(policy) : null;
    },

    update(userId: string, walletId: string, input: PolicyUpdate): PolicySaveResult {
      const changes = PolicyUpdateSchema.parse(input);
      try {
        const saved = store.update(userId, walletId, (current) => {
          if (!current) {
            const missing = INITIAL_FIELDS.filter((field) => changes[field] === undefined);
            if (missing.length > 0) {
              throw new PolicyRejected(`Initial policy is missing: ${missing.join(', ')}.`, 0);
            }
          }

          let candidate: UserConfigurables;
          try {
            candidate = parseUserConfigurables({
              ...current,
              ...changes,
              customChains: changes.customChains ??
                (changes.allowedChains === undefined ? current?.customChains :
                  current?.customChains?.filter((chain) => changes.allowedChains?.includes(chain.chainId))),
              version: '1',
              // Autopay is paused until the permission flow is implemented.
              autopay: { enabled: false, maximumTransactionAmount: '0' },
              // Future: autopay: changes.autopay ?? current?.autopay,
            }, '<policy update>');
          } catch (error) {
            if (!(error instanceof PolicyConfigError)) throw error;
            throw new PolicyRejected(error.issues.join('; '), 0);
          }

          const validation = validatePolicyLimits(candidate);
          if (!validation.success) throw new PolicyRejected(validation.reason, validation.policyId ?? 0);
          return candidate;
        });
        return { success: true, policy: visible(saved) };
      } catch (error) {
        if (error instanceof PolicyRejected) {
          return { success: false, reason: error.reason, policyId: error.policyId };
        }
        throw error;
      }
    },
  };
}

export type PolicyService = ReturnType<typeof createPolicyService>;
