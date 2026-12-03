import { formatUnits, isAddress, parseUnits, zeroAddress } from "viem";

import { appConfig } from "../../config/env";
import { AutopayApiError } from "./api";

export const NATIVE = zeroAddress;

export interface TokenMeta {
  readonly address: string;
  readonly symbol: string;
  readonly decimals: number;
}

export const nativeMeta = (chainId: number): TokenMeta => ({
  address: NATIVE,
  symbol: appConfig.chains.find((c) => c.id === chainId)?.symbol ?? "ETH",
  decimals: 18,
});

export const chainName = (chainId: number) => appConfig.chains.find((c) => c.id === chainId)?.name ?? `Chain ${chainId}`;

export const short = (address: string | null | undefined) =>
  address ? `${address.slice(0, 6)}…${address.slice(-4)}` : "-";

export function amount(base: string | bigint | null | undefined, meta: TokenMeta | undefined): string {
  if (base == null || !meta) return "-";
  const text = formatUnits(BigInt(base), meta.decimals);
  return `${text} ${meta.symbol}`;
}

/** "1.5" → base units; throws a readable error for anything that is not a positive decimal. */
export function toBase(text: string, decimals: number, label: string, allowZero = false): bigint {
  const trimmed = text.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) throw new Error(`${label}: enter a number.`);
  const value = parseUnits(trimmed, decimals);
  if (!allowZero && value <= 0n) throw new Error(`${label}: must be more than 0.`);
  return value;
}

export const fromBase = (base: string | bigint, decimals: number) => formatUnits(BigInt(base), decimals);

export function parseAddresses(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/[\s,]+/)) {
    const value = raw.trim();
    if (!value) continue;
    if (!isAddress(value)) throw new Error(`Not an address: ${value}`);
    if (!out.includes(value.toLowerCase())) out.push(value.toLowerCase());
  }
  return out;
}

export function duration(seconds: number): string {
  if (seconds === 0) return "none";
  if (seconds % 86_400 === 0) return `${seconds / 86_400} day${seconds === 86_400 ? "" : "s"}`;
  if (seconds % 3_600 === 0) return `${seconds / 3_600} hour${seconds === 3_600 ? "" : "s"}`;
  if (seconds % 60 === 0) return `${seconds / 60} min`;
  return `${seconds} s`;
}

export const when = (unixSeconds: number) => new Date(unixSeconds * 1000).toLocaleString();

export const PERIODS = [
  { label: "1 hour", seconds: 3_600 },
  { label: "1 day", seconds: 86_400 },
  { label: "1 week", seconds: 7 * 86_400 },
  { label: "30 days", seconds: 30 * 86_400 },
] as const;

export const COOLDOWNS = [
  { label: "None", seconds: 0 },
  { label: "10 minutes", seconds: 600 },
  { label: "1 hour", seconds: 3_600 },
  { label: "1 day", seconds: 86_400 },
] as const;

export const VALIDITY = [
  { label: "1 day", seconds: 86_400 },
  { label: "1 week", seconds: 7 * 86_400 },
  { label: "30 days", seconds: 30 * 86_400 },
  { label: "90 days", seconds: 90 * 86_400 },
] as const;

export function describe(error: unknown): string {
  if (error instanceof AutopayApiError) {
    const messages: Record<string, string> = {
      INVALID_INPUT: "Some of those settings are not allowed",
      CHAIN_NOT_ALLOWED: "Autopay is not available on this network.",
      NO_RPC_FOR_CHAIN: "This server has no RPC for that network.",
      NOT_OWNER: "Connect the wallet that owns this Autopay vault.",
      NOT_SET_UP: "Set up Autopay for this network first.",
      NOT_PENDING: "There is no setup waiting to be confirmed.",
      VAULT_OUTDATED: "This vault uses an older version of the contract and can't be restarted; create a new one.",
      VAULT_NOT_RECOGNIZED: "That address is not a genuine Autopay vault owned by your wallet with this device as executor",
      DEPLOY_NOT_FOUND: "The deploy transaction was not found or failed.",
      SOFT_POLICY_TOO_LOOSE: "That is above the on-chain limit. Raise it with an on-chain update (signed in your wallet) first",
      CHAIN_UNAVAILABLE: "The network could not be reached. Try again.",
      AUTOPAY_DISABLED: "Autopay is disabled on this server.",
      HTTP_404: "Autopay is unavailable on this server.",
      TOKEN_INVALID: "Your sign-in is no longer valid. Sign in again.",
      TOKEN_EXPIRED: "Your sign-in expired. Sign in again.",
    };
    const base = messages[error.code] ?? `Autopay request failed (${error.code})`;
    return error.detail && error.detail !== error.code ? `${base}: ${error.detail}.` : base.endsWith(".") ? base : `${base}.`;
  }
  const text = (error as { shortMessage?: string })?.shortMessage ?? (error instanceof Error ? error.message : "");
  if (/user rejected|denied/i.test(text)) return "You declined the request in your wallet.";
  return text || "Something went wrong.";
}

/** The vault's `updatePolicy` argument: every owner change in ONE transaction. Defaults leave everything unchanged. */
export interface PolicyUpdate {
  setLimits: { token: string; maxPerTx: bigint; periodLimit: bigint; periodDuration: bigint }[];
  disableTokens: string[];
  addRecipients: string[];
  removeRecipients: string[];
  /** Unix seconds; 0n = unchanged. */
  expiry: bigint;
  changeMinInterval: boolean;
  minInterval: bigint;
  /** address(0) = unchanged. */
  executor: string;
  /** 0 unchanged, 1 activate, 2 deactivate. */
  active: number;
}

export function policyUpdate(over: Partial<PolicyUpdate> = {}): PolicyUpdate {
  return {
    setLimits: [], disableTokens: [], addRecipients: [], removeRecipients: [], expiry: 0n,
    changeMinInterval: false, minInterval: 0n, executor: NATIVE, active: 0, ...over,
  };
}
