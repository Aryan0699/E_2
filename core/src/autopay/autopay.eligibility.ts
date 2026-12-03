// autopay.eligibility.ts
// Can this request be paid from the user's vault with no wallet prompt? Used twice:
//   - when the request is built (reference gate): if not, the request is refused with the reason, so the user can
//     send it without Autopay and sign it in their own wallet;
//   - right before each step is sent (executor): state may have changed since.
//
// Order: only plain transfers → local soft policy (subset of the hard one) → the vault contract itself (eth_call from
// the executor; this IS the hard check, there is no off-chain copy of the hard rules for single payments).

import { zeroHash, type Address } from 'viem';
import type { Logger } from '../logger/logger.js';
import { clampToHard, softCheck, softFromHard, type HardPolicy, type SoftPolicy } from './autopay.policy.js';
import type { AutopayRepository, AutopayVaultRow } from './autopay.repository.js';
import { transferOf, type VaultTransfer } from './vault/vault.calls.js';
import type { VaultChain } from './vault/vault.chain.js';

export type Eligibility =
  | { readonly ok: true; readonly transfers: readonly VaultTransfer[]; readonly hard: HardPolicy; readonly soft: SoftPolicy }
  | { readonly ok: false; readonly code: string };

export interface EligibilityDeps {
  readonly chain: VaultChain;
  readonly repository: AutopayRepository;
  readonly logger?: Logger;
  readonly now?: () => number;
}

/** Reads the hard policy and brings the stored soft policy inside it (audited when it had to be tightened). */
export async function syncSoftPolicy(deps: EligibilityDeps, vault: AutopayVaultRow): Promise<{ hard: HardPolicy; soft: SoftPolicy }> {
  const hard = await deps.chain.readPolicy(vault.chainId, vault.vaultAddress as Address);
  const stored = deps.repository.getSoftPolicy(vault.id) ?? softFromHard(hard);
  const { soft, changed } = clampToHard(stored, hard);
  if (changed) {
    const now = (deps.now ?? Date.now)();
    deps.repository.saveSoftPolicy(vault.id, soft, now);
    deps.repository.audit({ userId: vault.userId, vaultId: vault.id, action: 'soft_policy', outcome: 'clamped_to_hard', now });
  }
  return { hard, soft };
}

export async function checkEligibility(
  deps: EligibilityDeps,
  vault: AutopayVaultRow,
  steps: readonly { readonly to: string; readonly value: string; readonly data: string }[],
): Promise<Eligibility> {
  if (vault.status !== 'active' || !vault.vaultAddress) return { ok: false, code: 'autopay_not_set_up' };
  if (vault.paused) return { ok: false, code: 'autopay_paused' };
  if (steps.length === 0) return { ok: false, code: 'autopay_not_a_transfer' };
  const transfers: VaultTransfer[] = [];
  for (const step of steps) {
    const transfer = transferOf(step);
    if (!transfer) return { ok: false, code: 'autopay_not_a_transfer' };
    transfers.push(transfer);
  }

  let hard: HardPolicy;
  let soft: SoftPolicy;
  let nowSec: number;
  let lastPaid: Map<string, number>;
  try {
    ({ hard, soft } = await syncSoftPolicy(deps, vault));
    if (hard.executor !== vault.executorAddress) return { ok: false, code: 'autopay_executor_changed' };
    nowSec = await deps.chain.nowSec(vault.chainId);
    const [gas, need] = await Promise.all([deps.chain.balance(vault.chainId, vault.executorAddress), deps.chain.minExecutorGas(vault.chainId)]);
    if (gas < need) return { ok: false, code: 'autopay_executor_no_gas' };
    lastPaid = await deps.chain.lastPaid(vault.chainId, vault.vaultAddress, transfers.map((t) => t.to));
  } catch (error) {
    deps.logger?.warn({ err: error, vaultId: vault.id }, 'autopay eligibility: chain read failed');
    return { ok: false, code: 'autopay_chain_unavailable' };
  }

  const softFailure = softCheck(soft, hard, transfers, nowSec, lastPaid);
  if (softFailure) return { ok: false, code: softFailure };

  // Several payments in one request: the contract checks each on its own, so also make sure together they fit the
  // on-chain window and cooldown (the same rules as the contract, applied to the sum).
  if (transfers.length > 1) {
    const together = softCheck(softFromHard(hard), hard, transfers, nowSec, lastPaid);
    if (together) return { ok: false, code: together.replace('autopay_soft_', 'vault_') };
  }

  for (const transfer of transfers) {
    const code = await deps.chain.checkExecute(vault.chainId, vault.vaultAddress, vault.executorAddress, transfer, zeroHash);
    if (code) return { ok: false, code };
  }
  return { ok: true, transfers, hard, soft };
}
