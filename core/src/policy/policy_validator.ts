import type { AcrossWalletLimits, AssetLimit, PolicyCheckResult, UserConfigurables } from './policy.types.js';
import { policyIdForCode } from './policy.utils.js';

const UINT = /^(0|[1-9][0-9]*)$/;

function parseAmount(value: string): bigint {
  if (!UINT.test(value)) throw new Error('invalid limit');
  return BigInt(value);
}

function deny(code: string, message: string): PolicyCheckResult {
  return { success: false, reason: `${code}: ${message}`, policyId: policyIdForCode(code) };
}

function key(limit: AssetLimit): string {
  return `${limit.chainId}:${limit.asset.toLowerCase()}`;
}

function matching(limits: readonly AssetLimit[], limit: AssetLimit): AssetLimit | undefined {
  const wanted = key(limit);
  return limits.find((candidate) => key(candidate) === wanted);
}

/** Validates the configured cap hierarchy for each matching chain and asset. */
export function validatePolicyLimits(user: UserConfigurables): PolicyCheckResult {
  const transactionLimits = user.maximumTransactionAmounts;
  const promptLimits = user.maximumPromptAmounts ?? [];
  const dailyLimits = user.dailySpendingLimits;

  try {
    for (const transaction of transactionLimits) {
      const prompt = matching(promptLimits, transaction);
      if (prompt && parseAmount(transaction.amount) > parseAmount(prompt.amount)) {
        return deny('TRANSACTION_LIMIT_EXCEEDS_PROMPT_LIMIT',
          `The per-transaction limit for ${key(transaction)} exceeds the per-prompt limit.`);
      }
    }

    for (const prompt of promptLimits) {
      const daily = matching(dailyLimits, prompt);
      if (daily && parseAmount(prompt.amount) > parseAmount(daily.amount)) {
        return deny('PROMPT_LIMIT_EXCEEDS_DAILY_LIMIT',
          `The per-prompt limit for ${key(prompt)} exceeds the daily limit.`);
      }
    }

    for (const transaction of transactionLimits) {
      if (matching(promptLimits, transaction)) continue;
      const daily = matching(dailyLimits, transaction);
      if (daily && parseAmount(transaction.amount) > parseAmount(daily.amount)) {
        return deny('TRANSACTION_LIMIT_EXCEEDS_DAILY_LIMIT',
          `The per-transaction limit for ${key(transaction)} exceeds the daily limit.`);
      }
    }

    for (const daily of dailyLimits) {
      const monthly = matching(user.monthlySpendingLimits ?? [], daily);
      if (monthly && parseAmount(monthly.amount) < parseAmount(daily.amount)) {
        return deny('MONTHLY_LIMIT_BELOW_DAILY_LIMIT',
          `The monthly limit for ${key(daily)} is less than the daily limit.`);
      }
    }
    for (const prompt of promptLimits) {
      const monthly = matching(user.monthlySpendingLimits ?? [], prompt);
      if (monthly && parseAmount(monthly.amount) < parseAmount(prompt.amount)) {
        return deny('MONTHLY_LIMIT_BELOW_PROMPT_LIMIT',
          `The monthly limit for ${key(prompt)} is less than the per-prompt limit.`);
      }
    }
    for (const transaction of transactionLimits) {
      const monthly = matching(user.monthlySpendingLimits ?? [], transaction);
      if (monthly && parseAmount(monthly.amount) < parseAmount(transaction.amount)) {
        return deny('MONTHLY_LIMIT_BELOW_TRANSACTION_LIMIT',
          `The monthly limit for ${key(transaction)} is less than the per-transaction limit.`);
      }
    }
  } catch {
    return deny('INVALID_POLICY_LIMIT', 'The configured amount limits must be unsigned decimal strings.');
  }

  return { success: true, reason: 'success', policyId: null };
}

/** Validates shared spending caps for matching chains and assets. */
export function validateAcrossWalletLimits(
  limits: AcrossWalletLimits,
  wallets: readonly { walletAddress: string; policy: UserConfigurables }[] = [],
): PolicyCheckResult {
  try {
    for (const daily of limits.dailyTransLimitAcrossWallets) {
      const monthly = matching(limits.monthlyTransLimitAcrossWallets, daily);
      if (monthly && parseAmount(monthly.amount) < parseAmount(daily.amount)) {
        return deny('MONTHLY_ACROSS_WALLETS_LIMIT_BELOW_DAILY_LIMIT',
          `The monthly across-wallet limit for ${key(daily)} is less than the daily across-wallet limit.`);
      }
    }
    for (const { walletAddress, policy } of wallets) {
      const checks = [
        { limits: policy.dailySpendingLimits, code: 'MONTHLY_ACROSS_WALLETS_LIMIT_BELOW_WALLET_DAILY_LIMIT', label: 'daily' },
        { limits: policy.maximumPromptAmounts ?? [], code: 'MONTHLY_ACROSS_WALLETS_LIMIT_BELOW_WALLET_PROMPT_LIMIT', label: 'per-prompt' },
        { limits: policy.maximumTransactionAmounts, code: 'MONTHLY_ACROSS_WALLETS_LIMIT_BELOW_WALLET_TRANSACTION_LIMIT', label: 'per-transaction' },
      ];
      for (const check of checks) {
        for (const walletLimit of check.limits) {
          const monthly = matching(limits.monthlyTransLimitAcrossWallets, walletLimit);
          if (monthly && parseAmount(monthly.amount) < parseAmount(walletLimit.amount)) {
            return deny(check.code,
              `The monthly across-wallet limit for ${key(walletLimit)} is less than the ${check.label} limit for wallet ${walletAddress}.`);
          }
        }
      }
      const dailyChecks = [
        { limits: policy.dailySpendingLimits, code: 'DAILY_ACROSS_WALLETS_LIMIT_BELOW_WALLET_DAILY_LIMIT', label: 'daily' },
        { limits: policy.maximumPromptAmounts ?? [], code: 'DAILY_ACROSS_WALLETS_LIMIT_BELOW_WALLET_PROMPT_LIMIT', label: 'per-prompt' },
        { limits: policy.maximumTransactionAmounts, code: 'DAILY_ACROSS_WALLETS_LIMIT_BELOW_WALLET_TRANSACTION_LIMIT', label: 'per-transaction' },
      ];
      for (const check of dailyChecks) {
        for (const walletLimit of check.limits) {
          const daily = matching(limits.dailyTransLimitAcrossWallets, walletLimit);
          if (daily && parseAmount(daily.amount) < parseAmount(walletLimit.amount)) {
            return deny(check.code,
              `The daily across-wallet limit for ${key(walletLimit)} is less than the ${check.label} limit for wallet ${walletAddress}.`);
          }
        }
      }
      for (const walletLimit of policy.monthlySpendingLimits ?? []) {
        const monthly = matching(limits.monthlyTransLimitAcrossWallets, walletLimit);
        if (monthly && parseAmount(monthly.amount) < parseAmount(walletLimit.amount)) {
          return deny('MONTHLY_ACROSS_WALLETS_LIMIT_BELOW_WALLET_MONTHLY_LIMIT',
            `The monthly across-wallet limit for ${key(walletLimit)} is less than the monthly limit for wallet ${walletAddress}.`);
        }
      }
    }
  } catch {
    return deny('INVALID_POLICY_LIMIT', 'The configured amount limits must be unsigned decimal strings.');
  }

  return { success: true, reason: 'success', policyId: null };
}
