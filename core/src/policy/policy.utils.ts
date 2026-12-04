import type {
  AssetLimit,
  PolicyAsset,
  PolicyCheckResult,
  PolicyOutcome,
  PolicyReason,
} from './policy.types.js';

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const UINT_RE = /^(0|[1-9][0-9]*)$/;

/** Stable check identifiers; error codes can change without changing these IDs. */
const POLICY_IDS: Readonly<Record<string, number>> = {
  PROMPT_AMOUNT_LIMIT_EXCEEDED: 1,
  DAILY_USAGE_UNAVAILABLE: 2,
  DAILY_SPENDING_LIMIT_EXCEEDED: 2,
  MONTHLY_USAGE_UNAVAILABLE: 3,
  MONTHLY_SPENDING_LIMIT_EXCEEDED: 3,
  EMPTY_BATCH: 4,
  BATCH_TOO_LARGE: 5,
  DUPLICATE_TASK_ID: 6,
  UNSUPPORTED_OPERATION: 7,
  UNSUPPORTED_CHAIN: 8,
  UNSUPPORTED_ACCOUNT_TYPE: 9,
  INVALID_ACCOUNT_ADDRESS: 10,
  INVALID_RECIPIENT: 11,
  RECIPIENT_BLOCKED: 12,
  TRANSACTION_LIMIT_EXCEEDED: 13,
  GAS_LIMIT_EXCEEDED: 14,
  INVALID_GAS_REPORT: 14,
  TRANSACTION_LIMIT_EXCEEDS_PROMPT_LIMIT: 15,
  PROMPT_LIMIT_EXCEEDS_DAILY_LIMIT: 16,
  TRANSACTION_LIMIT_EXCEEDS_DAILY_LIMIT: 17,
  BATCH_LIMIT_UNAVAILABLE: 18,
  INVALID_POLICY_LIMIT: 19,
  INVALID_DAILY_SPENDING_DATA: 20,
  AUTOPAY_DISABLED: 21,
  EOA_AUTOPAY_UNSUPPORTED: 22,
  AUTOPAY_LIMIT_EXCEEDED: 23,
  DAILY_ACROSS_WALLETS_USAGE_UNAVAILABLE: 24,
  DAILY_ACROSS_WALLETS_LIMIT_EXCEEDED: 24,
  MONTHLY_ACROSS_WALLETS_USAGE_UNAVAILABLE: 25,
  MONTHLY_ACROSS_WALLETS_LIMIT_EXCEEDED: 25,
  MONTHLY_LIMIT_BELOW_DAILY_LIMIT: 26,
  MONTHLY_ACROSS_WALLETS_LIMIT_BELOW_DAILY_LIMIT: 27,
  MONTHLY_LIMIT_BELOW_PROMPT_LIMIT: 28,
  MONTHLY_LIMIT_BELOW_TRANSACTION_LIMIT: 29,
  MONTHLY_ACROSS_WALLETS_LIMIT_BELOW_WALLET_DAILY_LIMIT: 30,
  MONTHLY_ACROSS_WALLETS_LIMIT_BELOW_WALLET_PROMPT_LIMIT: 31,
  MONTHLY_ACROSS_WALLETS_LIMIT_BELOW_WALLET_TRANSACTION_LIMIT: 32,
  DAILY_ACROSS_WALLETS_LIMIT_BELOW_WALLET_DAILY_LIMIT: 33,
  DAILY_ACROSS_WALLETS_LIMIT_BELOW_WALLET_PROMPT_LIMIT: 34,
  DAILY_ACROSS_WALLETS_LIMIT_BELOW_WALLET_TRANSACTION_LIMIT: 35,
  MONTHLY_ACROSS_WALLETS_LIMIT_BELOW_WALLET_MONTHLY_LIMIT: 36,
};

export function policyIdForCode(code: string): number {
  return POLICY_IDS[code] ?? 0;
}

export function isAddress(value: string): boolean {
  return ADDRESS_RE.test(value);
}

export function normalizeAddress(value: string): string {
  return value.toLowerCase();
}

export function parseUint(value: string, field: string): bigint {
  if (!UINT_RE.test(value)) throw new Error(`${field} must be an unsigned decimal integer`);
  return BigInt(value);
}

export function assetKey(asset: PolicyAsset): string {
  if (asset.kind === 'native') return 'native';
  if (!asset.token || !isAddress(asset.token)) throw new Error('ERC-20 asset requires a valid token address');
  return normalizeAddress(asset.token);
}

export function findAssetLimit(
  limits: readonly AssetLimit[],
  chainId: number,
  asset: PolicyAsset,
): AssetLimit | undefined {
  const wanted = assetKey(asset);
  return limits.find(
    (limit) => limit.chainId === chainId && (limit.asset === 'native' ? limit.asset : normalizeAddress(limit.asset)) === wanted,
  );
}

export function finding(
  severity: Exclude<PolicyOutcome, 'ALLOW'>,
  code: string,
  message: string,
  taskId?: string,
): PolicyReason {
  const policyId = policyIdForCode(code);
  return taskId === undefined ? { severity, policyId, code, message } : { severity, policyId, code, message, taskId };
}

export function checkResult(reasons: readonly PolicyReason[]): PolicyCheckResult {
  if (reasons.length === 0) return { success: true, reason: 'success', policyId: null };
  const ordered = [...reasons].sort((left, right) => Number(right.severity === 'DENY') - Number(left.severity === 'DENY'));
  return {
    success: false,
    policyId: ordered[0]!.policyId,
    reason: ordered
      .map((item) => `${item.taskId ? `[${item.taskId}] ` : ''}${item.code}: ${item.message}`)
      .join('; '),
  };
}
