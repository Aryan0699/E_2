import type { TransactionHistoryReader } from '../repositories/policy-usage.repository.js';
import type { PolicyCheckResult, PolicyRequest, UserConfigurables } from './policy.types.js';
import { assetKey, checkResult, finding, parseUint } from './policy.utils.js';

const DAY_NS = 86_400_000_000_000n;
const MONTH_NS = 30n * DAY_NS;

/** Checks every task in one prompt; the caller invokes this once per full request. */
export function evaluateBatchLimits(
  request: PolicyRequest,
  user: UserConfigurables,
  history?: TransactionHistoryReader,
  nowNs: bigint = BigInt(Date.now()) * 1_000_000n,
): PolicyCheckResult {
  const totals = new Map<string, { chainId: number; asset: string; amount: bigint }>();
  try {
    for (const task of request.tasks) {
      const asset = assetKey(task.asset);
      const key = JSON.stringify([task.chainId, asset]);
      const previous = totals.get(key);
      totals.set(key, { chainId: task.chainId, asset, amount: (previous?.amount ?? 0n) + parseUint(task.amount, 'task amount') });
    }
    for (const item of totals.values()) {
      const matches = (limit: { chainId: number; asset: string }) => limit.chainId === item.chainId && limit.asset.toLowerCase() === item.asset;
      const promptLimit = user.maximumPromptAmounts?.find(matches);
      if (promptLimit && item.amount > parseUint(promptLimit.amount, 'prompt limit')) {
        return checkResult([finding('USER_APPROVAL', 'PROMPT_AMOUNT_LIMIT_EXCEEDED', 'Total amount in this prompt exceeds your configured limit.')]);
      }
      const dailyLimit = user.dailySpendingLimits.find(matches);
      if (dailyLimit) {
        if (!history) return checkResult([finding('DENY', 'DAILY_USAGE_UNAVAILABLE', 'Transaction history is unavailable.')]);
        const spent = history.sumSince({ userId: request.userId, walletId: request.walletId, chainId: item.chainId, asset: item.asset, fromNs: nowNs - DAY_NS, toNs: nowNs });
        if (spent < 0n) throw new Error('negative transaction total');
        if (spent + item.amount > parseUint(dailyLimit.amount, 'daily limit')) {
          return checkResult([finding('USER_APPROVAL', 'DAILY_SPENDING_LIMIT_EXCEEDED', 'Transactions in the past 24 hours plus this prompt exceed your configured limit.')]);
        }
      }
      const monthlyLimit = user.monthlySpendingLimits?.find(matches);
      if (monthlyLimit) {
        if (!history) return checkResult([finding('DENY', 'MONTHLY_USAGE_UNAVAILABLE', 'Transaction history is unavailable.')]);
        const spent = history.sumSince({ userId: request.userId, walletId: request.walletId, chainId: item.chainId, asset: item.asset, fromNs: nowNs - MONTH_NS, toNs: nowNs });
        if (spent < 0n) throw new Error('negative transaction total');
        if (spent + item.amount > parseUint(monthlyLimit.amount, 'monthly limit')) {
          return checkResult([finding('USER_APPROVAL', 'MONTHLY_SPENDING_LIMIT_EXCEEDED', 'Transactions in the past 30 days plus this prompt exceed your configured limit.')]);
        }
      }
    }
  } catch {
    return checkResult([finding('DENY', 'BATCH_LIMIT_UNAVAILABLE', 'Batch limits could not be evaluated safely.')]);
  }
  return checkResult([]);
}
