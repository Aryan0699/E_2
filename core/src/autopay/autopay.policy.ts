// autopay.policy.ts
// The two policy layers. Pure functions, no I/O.
//
//   HARD policy: lives in the user's AutopayVault contract. Only the owner's wallet can change it, and the contract
//                enforces it on every payment. It is the security boundary.
//   SOFT policy: lives in this local database. Free (no gas) to change, but it can only be a SUBSET of the hard policy:
//                caps <= hard caps, expiry <= hard expiry, cooldown >= hard cooldown, recipients ⊆ hard allowlist.
//                It lets the user tighten things instantly; it can never loosen what the contract allows.

import { z } from 'zod';
import type { VaultTransfer } from './vault/vault.calls.js';

export interface HardTokenPolicy {
  readonly token: string;
  readonly maxPerTx: bigint;
  readonly periodLimit: bigint;
  readonly periodDuration: number;
  readonly periodStart: number;
  readonly spentInPeriod: bigint;
  readonly balance: bigint;
}

export interface HardPolicy {
  readonly owner: string;
  readonly executor: string;
  readonly active: boolean;
  /** Unix seconds. */
  readonly expiry: number;
  /** Seconds between two payments to the same recipient. */
  readonly minInterval: number;
  readonly recipients: readonly string[];
  readonly tokens: readonly HardTokenPolicy[];
}

const Uint = z.string().regex(/^(0|[1-9]\d{0,77})$/);
const Addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((a) => a.toLowerCase());

export const SoftPolicySchema = z.strictObject({
  paused: z.boolean(),
  expiry: z.int().nonnegative(),
  minInterval: z.int().nonnegative(),
  recipients: z.array(Addr).max(200),
  tokens: z.array(z.strictObject({ token: Addr, maxPerTx: Uint, periodLimit: Uint })).max(50),
});
export type SoftPolicy = z.infer<typeof SoftPolicySchema>;

const lower = (a: string) => a.toLowerCase();

/** The soft policy that equals the hard policy (used right after setup and to reset). */
export function softFromHard(hard: HardPolicy): SoftPolicy {
  return {
    paused: false,
    expiry: hard.expiry,
    minInterval: hard.minInterval,
    recipients: hard.recipients.map(lower),
    tokens: hard.tokens.map((t) => ({ token: lower(t.token), maxPerTx: t.maxPerTx.toString(), periodLimit: t.periodLimit.toString() })),
  };
}

/** Every way `soft` would loosen `hard`. Empty = a valid subset. */
export function subsetViolations(soft: SoftPolicy, hard: HardPolicy): string[] {
  const out: string[] = [];
  if (soft.expiry > hard.expiry) out.push('expiry_after_hard_expiry');
  if (soft.minInterval < hard.minInterval) out.push('cooldown_shorter_than_hard');
  const allowed = new Set(hard.recipients.map(lower));
  for (const r of soft.recipients) if (!allowed.has(r)) out.push(`recipient_not_in_hard_allowlist:${r}`);
  const hardTokens = new Map(hard.tokens.map((t) => [lower(t.token), t]));
  for (const t of soft.tokens) {
    const h = hardTokens.get(t.token);
    if (!h) { out.push(`token_not_in_hard_policy:${t.token}`); continue; }
    if (BigInt(t.maxPerTx) > h.maxPerTx) out.push(`max_per_tx_above_hard:${t.token}`);
    if (BigInt(t.periodLimit) > h.periodLimit) out.push(`period_limit_above_hard:${t.token}`);
    if (BigInt(t.maxPerTx) > BigInt(t.periodLimit)) out.push(`max_per_tx_above_period_limit:${t.token}`);
  }
  return out;
}

/** Tightens `soft` until it fits inside `hard` (after the owner lowered the hard policy on chain). */
export function clampToHard(soft: SoftPolicy, hard: HardPolicy): { readonly soft: SoftPolicy; readonly changed: boolean } {
  const allowed = new Set(hard.recipients.map(lower));
  const hardTokens = new Map(hard.tokens.map((t) => [lower(t.token), t]));
  const min = (a: bigint, b: bigint) => (a < b ? a : b);
  const next: SoftPolicy = {
    paused: soft.paused,
    expiry: Math.min(soft.expiry, hard.expiry),
    minInterval: Math.max(soft.minInterval, hard.minInterval),
    recipients: soft.recipients.filter((r) => allowed.has(r)),
    tokens: soft.tokens.flatMap((t) => {
      const h = hardTokens.get(t.token);
      if (!h) return [];
      const periodLimit = min(BigInt(t.periodLimit), h.periodLimit);
      return [{ token: t.token, maxPerTx: min(min(BigInt(t.maxPerTx), h.maxPerTx), periodLimit).toString(), periodLimit: periodLimit.toString() }];
    }),
  };
  return { soft: next, changed: JSON.stringify(next) !== JSON.stringify(soft) };
}

/**
 * A local (no gas) update is accepted iff the result is still inside the hard ceiling. So the user can tighten, pause,
 * uncheck recipients, and later re-check them or relax back UP TO the on-chain values. Anything above the ceiling
 * (a higher cap, a later expiry, a shorter cooldown, a recipient or token the contract does not allow) is refused here
 * and needs the on-chain update signed by the owner's wallet.
 */
export function validateLocalUpdate(next: SoftPolicy, hard: HardPolicy): string[] {
  return subsetViolations(next, hard);
}

/** Spending already counted in the current on-chain window for a token (0 once the window has rolled over). */
export function spentNow(t: HardTokenPolicy, nowSec: number): bigint {
  return nowSec >= t.periodStart + t.periodDuration ? 0n : t.spentInPeriod;
}

/**
 * The soft check for one ticket. Returns a reason code, or undefined when every transfer fits the soft policy.
 * `lastPaid` = on-chain last payment time (unix seconds, 0 = never) per recipient.
 */
export function softCheck(
  soft: SoftPolicy,
  hard: HardPolicy,
  transfers: readonly VaultTransfer[],
  nowSec: number,
  lastPaid: ReadonlyMap<string, number>,
): string | undefined {
  if (soft.paused) return 'autopay_paused';
  if (nowSec >= soft.expiry) return 'autopay_soft_expired';
  const recipients = new Set(soft.recipients);
  const tokens = new Map(soft.tokens.map((t) => [t.token, t]));
  const hardTokens = new Map(hard.tokens.map((t) => [lower(t.token), t]));
  const seen = new Set<string>();
  const totals = new Map<string, bigint>();
  for (const transfer of transfers) {
    const to = lower(transfer.to);
    const token = lower(transfer.token);
    if (!recipients.has(to)) return 'autopay_soft_recipient_not_allowed';
    const t = tokens.get(token);
    if (!t) return 'autopay_soft_token_not_allowed';
    if (transfer.amount > BigInt(t.maxPerTx)) return 'autopay_soft_over_max_per_tx';
    if (seen.has(to) && soft.minInterval > 0) return 'autopay_soft_cooldown';
    seen.add(to);
    const last = lastPaid.get(to) ?? 0;
    if (last > 0 && nowSec < last + soft.minInterval) return 'autopay_soft_cooldown';
    const total = (totals.get(token) ?? 0n) + transfer.amount;
    totals.set(token, total);
    const h = hardTokens.get(token);
    const spent = h ? spentNow(h, nowSec) : 0n;
    if (spent + total > BigInt(t.periodLimit)) return 'autopay_soft_over_period_limit';
  }
  return undefined;
}
