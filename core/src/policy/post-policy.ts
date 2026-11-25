import type { PolicyUsageRepository } from '../repositories/policy-usage.repository.js';
import type {
  PolicyCheckResult,
  PolicyReason,
  PolicyRequest,
  SimulationReport,
  UserConfigurables,
} from './policy.types.js';
import {
  assetKey,
  checkResult,
  findAssetLimit,
  finding,
  parseUint,
} from './policy.utils.js';

export interface PostPolicyOptions {
  readonly usage?: PolicyUsageRepository;
  readonly now?: Date;
}

export function evaluatePostPolicy(
  request: PolicyRequest,
  simulation: SimulationReport,
  user: UserConfigurables,
  options: PostPolicyOptions = {},
): PolicyCheckResult {
  const gasFailure = checkGas(simulation, user);
  if (gasFailure) return checkResult([gasFailure]);
  // V2 TODO: daily spending is intentionally disabled until the transaction
  // database, IST day boundaries, and atomic batch reservations are available.
  // const dailyFailure = checkDailySpending(request, user, options.usage, options.now ?? new Date());
  // if (dailyFailure) return checkResult([dailyFailure]);

  return checkResult([]);
}

function checkGas(simulation: SimulationReport, user: UserConfigurables): PolicyReason | undefined {
  const limit = user.maximumGasCosts.find((candidate) => candidate.chainId === simulation.chain.chainId);
  if (!limit) return undefined;
  try {
    const reportedMaximum = parseUint(simulation.gas.maximum, 'maximum gas cost');
    if (reportedMaximum > parseUint(limit.amount, 'configured maximum gas cost')) {
      return finding(
        'USER_APPROVAL',
        'GAS_LIMIT_EXCEEDED',
        'The simulated maximum gas cost exceeds your configured limit.',
      );
    }
  } catch {
    return finding('DENY', 'INVALID_GAS_REPORT', 'The simulation contains an invalid gas value.');
  }
  return undefined;
}

/** V2 scaffold; intentionally not called by evaluatePostPolicy. */
function checkDailySpending(
  request: PolicyRequest,
  user: UserConfigurables,
  usage: PolicyUsageRepository | undefined,
  now: Date,
): PolicyReason | undefined {
  if (user.dailySpendingLimits.length === 0) return undefined;
  if (!usage) {
    return finding('DENY', 'DAILY_USAGE_UNAVAILABLE', 'Daily spending is configured but its usage store is unavailable.');
  }

  const proposed = new Map<string, { chainId: number; asset: string; amount: bigint }>();
  try {
    for (const task of request.tasks) {
      const asset = assetKey(task.asset);
      const key = `${task.chainId}:${asset}`;
      const current = proposed.get(key);
      proposed.set(key, {
        chainId: task.chainId,
        asset,
        amount: (current?.amount ?? 0n) + parseUint(task.amount, 'daily spending task amount'),
      });
    }

    const date = now.toISOString().slice(0, 10);
    for (const item of proposed.values()) {
      const limit = findAssetLimit(user.dailySpendingLimits, item.chainId, {
        kind: item.asset === 'native' ? 'native' : 'erc20',
        ...(item.asset === 'native' ? {} : { token: item.asset }),
      });
      if (!limit) continue;
      const committed = usage.getCommitted({ userId: request.userId, walletAddress: request.walletAddress, chainId: item.chainId, asset: item.asset, date });
      if (committed + item.amount > parseUint(limit.amount, 'configured daily spending limit')) {
        return finding(
          'USER_APPROVAL',
          'DAILY_SPENDING_LIMIT_EXCEEDED',
          'This request would exceed your configured daily spending limit.',
        );
      }
    }
  } catch {
    return finding('DENY', 'INVALID_DAILY_SPENDING_DATA', 'Daily spending could not be evaluated safely.');
  }
  return undefined;
}

/** V2 scaffold; do not call until daily-spending enforcement is enabled. */
export function recordCommittedSpending(
  request: PolicyRequest,
  usage: PolicyUsageRepository,
  now = new Date(),
): void {
  const date = now.toISOString().slice(0, 10);
  for (const task of request.tasks) {
    usage.addCommitted(
      { userId: request.userId, walletAddress: request.walletAddress, chainId: task.chainId, asset: assetKey(task.asset), date },
      parseUint(task.amount, 'committed task amount'),
    );
  }
}
