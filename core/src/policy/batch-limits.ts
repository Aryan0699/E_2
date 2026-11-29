import type { TransactionHistoryReader } from '../repositories/policy-usage.repository.js';
import type { AcrossWalletLimits, AssetLimit, PolicyCheckResult, PolicyRequest, UserConfigurables } from './policy.types.js';
import { assetKey, checkResult, finding, parseUint } from './policy.utils.js';

const DAY_NS = 86_400_000_000_000n;
const MONTH_NS = 30n * DAY_NS;

function promptTotals(request: PolicyRequest): Map<string, { chainId: number; asset: string; amount: bigint }> {
  const totals = new Map<string, { chainId: number; asset: string; amount: bigint }>();
  for (const task of request.tasks) {
    for (const spending of [task, ...(task.additionalSpending ?? [])]) {
      const asset = assetKey(spending.asset);
      const key = JSON.stringify([task.chainId, asset]);
      const previous = totals.get(key);
      totals.set(key, { chainId: task.chainId, asset, amount: (previous?.amount ?? 0n) + parseUint(spending.amount, 'task amount') });
    }
  }
  return totals;
}

function checkAcrossWalletWindow(
  request: PolicyRequest,
  limits: readonly AssetLimit[],
  history: TransactionHistoryReader | undefined,
  nowNs: bigint,
  windowNs: bigint,
  unavailableCode: string,
  exceededCode: string,
  label: string,
): PolicyCheckResult {
  if (limits.length === 0) return checkResult([]);
  try {
    for (const item of promptTotals(request).values()) {
      const limit = limits.find((entry) => entry.chainId === item.chainId && entry.asset.toLowerCase() === item.asset);
      if (!limit) continue;
      if (!history) return checkResult([finding('DENY', unavailableCode, 'Transaction history across wallets is unavailable.')]);
      const spent = history.sumAcrossWalletsSince({
        userId: request.userId, chainId: item.chainId, asset: item.asset,
        fromNs: nowNs - windowNs, toNs: nowNs,
      });
      if (spent < 0n) throw new Error('negative transaction total');
      if (spent + item.amount > parseUint(limit.amount, 'across-wallet limit')) {
        return checkResult([finding('USER_APPROVAL', exceededCode,
          `Transactions across your wallets in the past ${label} plus this prompt exceed your configured limit.`)]);
      }
    }
  } catch {
    return checkResult([finding('DENY', unavailableCode, 'Spending across wallets could not be evaluated safely.')]);
  }
  return checkResult([]);
}

export function checkDailyTransactionsAcrossWallets(
  request: PolicyRequest, limits: AcrossWalletLimits | null | undefined,
  history?: TransactionHistoryReader, nowNs: bigint = BigInt(Date.now()) * 1_000_000n,
): PolicyCheckResult {
  return checkAcrossWalletWindow(request, limits?.dailyTransLimitAcrossWallets ?? [], history, nowNs, DAY_NS,
    'DAILY_ACROSS_WALLETS_USAGE_UNAVAILABLE', 'DAILY_ACROSS_WALLETS_LIMIT_EXCEEDED', '24 hours');
}

export function checkMonthlyTransactionsAcrossWallets(
  request: PolicyRequest, limits: AcrossWalletLimits | null | undefined,
  history?: TransactionHistoryReader, nowNs: bigint = BigInt(Date.now()) * 1_000_000n,
): PolicyCheckResult {
  return checkAcrossWalletWindow(request, limits?.monthlyTransLimitAcrossWallets ?? [], history, nowNs, MONTH_NS,
    'MONTHLY_ACROSS_WALLETS_USAGE_UNAVAILABLE', 'MONTHLY_ACROSS_WALLETS_LIMIT_EXCEEDED', '30 days');
}

/** Checks totals over the supplied batch; prepare() supplies its final executable candidate. */
export function evaluateBatchLimits(
  request: PolicyRequest,
  user: UserConfigurables,
  history?: TransactionHistoryReader,
  nowNs: bigint = BigInt(Date.now()) * 1_000_000n,
  acrossWallets?: AcrossWalletLimits | null,
): PolicyCheckResult {
  if (
    (user.maximumPromptAmounts?.length ?? 0) === 0 &&
    user.dailySpendingLimits.length === 0 &&
    (user.monthlySpendingLimits?.length ?? 0) === 0 &&
    (acrossWallets?.dailyTransLimitAcrossWallets.length ?? 0) === 0 &&
    (acrossWallets?.monthlyTransLimitAcrossWallets.length ?? 0) === 0
  ) return checkResult([]);
  try {
    const totals = promptTotals(request);
    for (const item of totals.values()) {
      const matches = (limit: { chainId: number; asset: string }) => limit.chainId === item.chainId && limit.asset.toLowerCase() === item.asset;
      const promptLimit = user.maximumPromptAmounts?.find(matches);
      if (promptLimit && item.amount > parseUint(promptLimit.amount, 'prompt limit')) {
        return checkResult([finding('USER_APPROVAL', 'PROMPT_AMOUNT_LIMIT_EXCEEDED', 'Total amount in this prompt exceeds your configured limit.')]);
      }
      const dailyLimit = user.dailySpendingLimits.find(matches);
      if (dailyLimit) {
        if (!history) return checkResult([finding('DENY', 'DAILY_USAGE_UNAVAILABLE', 'Transaction history is unavailable.')]);
        const spent = history.sumSince({ userId: request.userId, walletAddress: request.walletAddress, chainId: item.chainId, asset: item.asset, fromNs: nowNs - DAY_NS, toNs: nowNs });
        if (spent < 0n) throw new Error('negative transaction total');
        if (spent + item.amount > parseUint(dailyLimit.amount, 'daily limit')) {
          return checkResult([finding('USER_APPROVAL', 'DAILY_SPENDING_LIMIT_EXCEEDED', 'Transactions in the past 24 hours plus this prompt exceed your configured limit.')]);
        }
      }
      const monthlyLimit = user.monthlySpendingLimits?.find(matches);
      if (monthlyLimit) {
        if (!history) return checkResult([finding('DENY', 'MONTHLY_USAGE_UNAVAILABLE', 'Transaction history is unavailable.')]);
        const spent = history.sumSince({ userId: request.userId, walletAddress: request.walletAddress, chainId: item.chainId, asset: item.asset, fromNs: nowNs - MONTH_NS, toNs: nowNs });
        if (spent < 0n) throw new Error('negative transaction total');
        if (spent + item.amount > parseUint(monthlyLimit.amount, 'monthly limit')) {
          return checkResult([finding('USER_APPROVAL', 'MONTHLY_SPENDING_LIMIT_EXCEEDED', 'Transactions in the past 30 days plus this prompt exceed your configured limit.')]);
        }
      }
    }
    const dailyAcross = checkDailyTransactionsAcrossWallets(request, acrossWallets, history, nowNs);
    if (!dailyAcross.success) return dailyAcross;
    const monthlyAcross = checkMonthlyTransactionsAcrossWallets(request, acrossWallets, history, nowNs);
    if (!monthlyAcross.success) return monthlyAcross;
  } catch {
    return checkResult([finding('DENY', 'BATCH_LIMIT_UNAVAILABLE', 'Batch limits could not be evaluated safely.')]);
  }
  return checkResult([]);
}
