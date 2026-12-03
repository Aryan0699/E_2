// autopay.reference-gate.ts
// For a request the user explicitly sent with the Autopay option, the payment comes from the user's own vault:
// the host (never the model) swaps the account to the vault address and the chain to the vault's chain.
//
// Before swapping, the request is checked against the soft policy and the vault contract (eth_call). If it does not
// fit, NOTHING is built: the model gets a reason to tell the user, who can resend without Autopay and sign it in their
// own wallet. A request is never silently moved from Autopay to the wallet or the other way round.

import type { ChatScope, ReferenceGate } from '../chat/agent-runtime.js';
import { checkEligibility, type EligibilityDeps } from './autopay.eligibility.js';
import type { AutopayRepository, AutopayVaultRow } from './autopay.repository.js';
import { reasonText } from './autopay.report.js';

type SelectDeps = { readonly repository: AutopayRepository; readonly enabled: boolean };

/** The user's active, un-paused vault this opted-in request is tagged with. Same answer in the core and MCP processes. */
export function selectAutopayVault(scope: Pick<ChatScope, 'userId' | 'executionMode' | 'autopaySessionRef'>, chainId: number | undefined, deps: SelectDeps): AutopayVaultRow | undefined {
  if (!deps.enabled || scope.executionMode !== 'autopay' || !scope.autopaySessionRef) return undefined;
  const vault = deps.repository.vaultById(scope.autopaySessionRef);
  if (!vault || vault.userId !== scope.userId || vault.status !== 'active' || !vault.vaultAddress || vault.paused) return undefined;
  if (chainId !== undefined && vault.chainId !== chainId) return undefined;
  return vault;
}

export function withAutopayAccount(gate: ReferenceGate, deps: SelectDeps & { readonly eligibility?: EligibilityDeps }): ReferenceGate {
  return {
    ...gate,
    // Pass toolName through: the gate's contract-tool rules (literal names, names in contract text) depend on it.
    async resolveArgs(args, scope, toolName) {
      const resolved = await gate.resolveArgs(args, scope, toolName);
      if (!resolved.ok || !resolved.args || !Array.isArray(resolved.args.steps) || scope.executionMode !== 'autopay') return resolved;
      const chainId = resolved.args.chainId;
      const vault = selectAutopayVault(scope, typeof chainId === 'number' ? chainId : undefined, deps);
      if (!vault) {
        return {
          ok: false, code: 'AUTOPAY_NOT_SET_UP',
          message: 'Autopay is not set up, is paused, or is for another network. Nothing was sent. '
            + 'The user can turn it on from the Autopay page, or send this request without Autopay to sign it in their wallet.',
        };
      }
      if (deps.eligibility) {
        const steps = (resolved.args.steps as unknown[]).map((s) => {
          const step = (s ?? {}) as Record<string, unknown>;
          return { to: String(step.to ?? ''), value: String(step.value ?? ''), data: String(step.data ?? '') };
        });
        const verdict = await checkEligibility(deps.eligibility, vault, steps);
        if (!verdict.ok) {
          deps.repository.audit({ userId: vault.userId, vaultId: vault.id, action: 'route', outcome: verdict.code, now: Date.now() });
          return {
            ok: false, code: 'AUTOPAY_NOT_ELIGIBLE',
            message: `${reasonText(verdict.code)} Nothing was sent. The user can send this request without Autopay to sign it in their wallet.`,
          };
        }
        deps.repository.audit({ userId: vault.userId, vaultId: vault.id, action: 'route', outcome: 'autopay_eligible', now: Date.now() });
      }
      return { ok: true, args: { ...resolved.args, chainId: vault.chainId, account: { type: 'eoa', address: vault.vaultAddress } } };
    },
    maskOutput: (text, scope) => gate.maskOutput(text, scope),
  };
}

export { policyAddressFor } from './autopay.repository.js';
