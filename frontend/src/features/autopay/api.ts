import { appConfig } from "../../config/env";

/** One token's on-chain hard limits and live counters, as read from the vault. Amounts are base-unit strings. */
export interface HardToken {
  readonly token: string;
  readonly maxPerTx: string;
  readonly periodLimit: string;
  readonly periodDuration: number;
  readonly periodStart: number;
  readonly spentInPeriod: string;
  readonly remainingInPeriod: string;
  readonly balance: string;
}

/** The vault contract's policy (only the owner's wallet can change it; the contract enforces it). */
export interface HardPolicy {
  readonly owner: string;
  readonly executor: string;
  readonly active: boolean;
  /** Unix seconds. */
  readonly expiry: number;
  readonly minInterval: number;
  readonly recipients: string[];
  readonly tokens: HardToken[];
}

/** Local, 0-gas rules: always a subset of the hard policy. */
export interface SoftPolicy {
  readonly paused: boolean;
  readonly expiry: number;
  readonly minInterval: number;
  readonly recipients: string[];
  readonly tokens: { token: string; maxPerTx: string; periodLimit: string }[];
}

export interface AutopayStatus {
  /** Server capability, distinct from whether this user has a vault. */
  readonly available: boolean;
  readonly chainId: number;
  readonly hasRpc: boolean;
  readonly state: "none" | "pending" | "active";
  readonly vault: {
    readonly id: string;
    readonly vaultAddress: `0x${string}` | null;
    readonly ownerAddress: `0x${string}`;
    readonly executorAddress: `0x${string}`;
    readonly executorBalanceWei: string | null;
    /** ETH the executor needs for one payment at the current gas price. */
    readonly executorMinGasWei: string | null;
    readonly paused: boolean;
    readonly deployTxHash: string | null;
  } | null;
  readonly hard: HardPolicy | null;
  readonly soft: SoftPolicy | null;
  /** Can pay right now (active, not paused, not revoked or expired, executor has gas). */
  readonly ready: boolean;
  /** Why not: autopay_not_set_up | autopay_paused | autopay_executor_no_gas | vault_revoked | vault_expired | … */
  readonly notReady: string | null;
  /** Vaults you own on this chain that this device stopped using: restart instead of redeploying. */
  readonly previousVaults: string[];
  readonly chainError: string | null;
}

export interface SetupInput {
  readonly chainId: number;
  readonly expiry: number;
  readonly minInterval: number;
  readonly recipients: string[];
  readonly tokens: { token: string; maxPerTx: string; periodLimit: string; periodDuration: number }[];
  readonly depositWei: string;
}

export interface VaultEvent {
  readonly event: string;
  readonly args: Record<string, unknown>;
  readonly blockNumber: string | null;
  readonly txHash: string | null;
}

export interface AuditRow {
  readonly action: string;
  readonly outcome: string;
  readonly detail: string | null;
  readonly createdAt: number;
}

export interface TokenChange {
  readonly token: string;
  readonly symbol: string | null;
  readonly decimals: number | null;
  readonly change: string;
}

export interface AutopayStepReport {
  readonly stepIndex: number;
  readonly kind: string | null;
  readonly attempted: { from: string; to: string; valueWei: string; selector: string | null; dataBytes: number };
  readonly simulated: { status: string; gasUsed: string; gasCostWei: string; nativeChangeWei: string; tokenChanges: TokenChange[] } | null;
  readonly actual: {
    status: "confirmed" | "reverted" | "mismatch" | "pending";
    txHash: string;
    blockNumber: string | null;
    gasUsed: string | null;
    effectiveGasPriceWei: string | null;
    gasCostWei: string | null;
    chargedWei: string | null;
  } | null;
  readonly outcome: "succeeded" | "failed" | "not_sent";
  readonly reasonCode: string | null;
  readonly reason: string | null;
}

export interface AutopayReport {
  readonly ticketId: string;
  readonly chainId: number;
  readonly from: string;
  readonly status: "running" | "succeeded" | "failed" | "declined";
  readonly headline: string;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly steps: AutopayStepReport[];
  readonly totals: {
    simulatedNativeChangeWei: string | null;
    simulatedGasCostWei: string | null;
    simulatedTokenChanges: TokenChange[];
    chargedWei: string;
    gasUsed: string;
  };
  readonly failure: { stepIndex: number | null; reasonCode: string; reason: string } | null;
  readonly budget: { budgetWei: string; spentWei: string; remainingWei: string } | null;
}

export class AutopayApiError extends Error {
  constructor(readonly code: string, readonly detail?: string) {
    super(code);
    this.name = "AutopayApiError";
  }
}

/** Every call needs the user's own session token; the agent's token is refused by the server. */
export function createAutopayApi(token: string) {
  const base = `${appConfig.apiUrl}/autopay`;
  async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const response = await fetch(`${base}${path}`, {
      method,
      cache: "no-store",
      credentials: "include",
      headers: {
        accept: "application/json",
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const parsed = (await response.json().catch(() => undefined)) as { code?: string; message?: string } | undefined;
    if (!response.ok) throw new AutopayApiError(parsed?.code ?? `HTTP_${response.status}`, parsed?.message);
    return parsed as T;
  }
  return {
    status: (chainId: number) => call<AutopayStatus>("GET", `?chainId=${chainId}`),
    abi: () => call<{ abi: readonly unknown[] }>("GET", "/abi").then((r) => r.abi),
    prepare: (input: SetupInput) =>
      call<{ recordId: string; executorAddress: `0x${string}`; deploy: { data: `0x${string}`; value: string } }>("POST", "/prepare", input),
    confirm: (input: { chainId: number; txHash?: string; vaultAddress?: string }) => call<AutopayStatus>("POST", "/confirm", input),
    reuse: (chainId: number, vaultAddress: string) =>
      call<{ recordId: string; executorAddress: `0x${string}` }>("POST", "/reuse", { chainId, vaultAddress }),
    sync: (chainId: number) => call<AutopayStatus>("POST", "/sync", { chainId }),
    updateSoft: (chainId: number, policy: SoftPolicy) => call<AutopayStatus>("POST", "/soft", { chainId, policy }),
    pause: (chainId: number, paused: boolean) => call<AutopayStatus>("POST", "/pause", { chainId, paused }),
    forget: (chainId: number) => call<AutopayStatus>("POST", "/forget", { chainId }),
    results: (chainId: number, limit = 10) =>
      call<{ results: AutopayReport[] }>("GET", `/results?chainId=${chainId}&limit=${limit}`).then((r) => r.results),
    audit: (chainId: number, limit = 50) => call<{ audit: AuditRow[] }>("GET", `/audit?chainId=${chainId}&limit=${limit}`).then((r) => r.audit),
    events: (chainId: number) => call<{ events: VaultEvent[] }>("GET", `/events?chainId=${chainId}`).then((r) => r.events),
  };
}

export type AutopayApi = ReturnType<typeof createAutopayApi>;
