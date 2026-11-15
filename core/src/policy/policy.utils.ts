import type {
  AssetLimit,
  PolicyAsset,
  PolicyCheckResult,
  PolicyOutcome,
  PolicyReason,
} from './policy.types.js';

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const UINT_RE = /^(0|[1-9][0-9]*)$/;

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
  return taskId === undefined ? { severity, code, message } : { severity, code, message, taskId };
}

export function checkResult(reasons: readonly PolicyReason[]): PolicyCheckResult {
  if (reasons.length === 0) return { success: true, reason: 'success' };
  const ordered = [...reasons].sort((left, right) => Number(right.severity === 'DENY') - Number(left.severity === 'DENY'));
  return {
    success: false,
    reason: ordered
      .map((item) => `${item.taskId ? `[${item.taskId}] ` : ''}${item.code}: ${item.message}`)
      .join('; '),
  };
}
