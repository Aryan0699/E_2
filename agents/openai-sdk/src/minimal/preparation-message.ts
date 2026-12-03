/** Friendly policy explanation from trusted preparation outcomes, not model prose. */
export function unsupportedOperationExplanation(value: unknown): string | undefined {
  const r = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const rows = [r.outcomes, r.originalOutcomes, r.droppedSteps].flatMap((items) => Array.isArray(items) ? items : [])
    .filter((item): item is Record<string, unknown> => !!item && typeof item === 'object');
  const denied = rows.filter((item) => item.reasonCode === 'unsupported_operation');
  if (!denied.length && String(r.reasonCode ?? r.errorCode ?? '').toLowerCase() !== 'unsupported_operation') return;
  const kinds = new Set(denied.map((item) => item.kind).filter((kind) => typeof kind === 'string'));
  const description = kinds.size === 1 && kinds.has('contract_call')
    ? 'Your wallet policy has contract calls disabled. Swaps and token approvals require this permission, so the contract interaction was blocked before simulation.'
    : kinds.size === 1 && kinds.has('native_transfer')
      ? 'Your wallet policy has native ETH transfers disabled, so this transfer was blocked before simulation.'
      : kinds.size === 1 && kinds.has('erc20_transfer')
        ? 'Your wallet policy has ERC-20 transfers disabled, so this transfer was blocked before simulation.'
        : 'One or more requested transaction types are disabled in your wallet policy.';
  return `${description} Check the allowed operations in Permissions for the execution wallet and enable the required type only if intended. Nothing was sent.`;
}
