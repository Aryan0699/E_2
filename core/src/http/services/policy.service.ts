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
import { policyIdForCode } from '../../policy/policy.utils.js';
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
            const validation = validateAcrossWalletLimits(candidate, store.listForUser(userId));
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

    get(userId: string, walletAddress: string): VisiblePolicy | null {
      const policy = store.get(userId, walletAddress);
      return policy ? visible(policy) : null;
    },

    update(userId: string, walletAddress: string, input: PolicyUpdate): PolicySaveResult {
      const changes = PolicyUpdateSchema.parse(input);
      try {
        const saved = store.update(userId, walletAddress, (current) => {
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
            throw new PolicyRejected(error.issues.join('; '), policyIdForCode('INVALID_POLICY_LIMIT'));
          }

          const validation = validatePolicyLimits(candidate);
          if (!validation.success) throw new PolicyRejected(validation.reason, validation.policyId ?? 0);
          const across = acrossStore.get(userId);
          if (across) {
            const sharedValidation = validateAcrossWalletLimits(across, [{ walletAddress, policy: candidate }]);
            if (!sharedValidation.success) {
              throw new PolicyRejected(sharedValidation.reason, sharedValidation.policyId ?? 0);
            }
          }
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
