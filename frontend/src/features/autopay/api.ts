import { appConfig } from "../../config/env";

export interface AutopayStatus {
  /** Server capability, distinct from whether this user's session is enabled. */
  readonly available?: boolean;
  readonly enabled: boolean;
  readonly chainId: number;
  readonly address: `0x${string}` | null;
  readonly hasPassphrase: boolean;
  readonly budgetWei: string | null;
  readonly spentWei: string | null;
  readonly remainingWei: string | null;
  readonly maxTxWei: string | null;
  readonly expiresAt: number | null;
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
  constructor(readonly code: string) {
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
    const parsed = (await response.json().catch(() => undefined)) as { code?: string } | undefined;
    if (!response.ok) throw new AutopayApiError(parsed?.code ?? `HTTP_${response.status}`);
    return parsed as T;
  }
  return {
    status: (chainId: number) => call<AutopayStatus>("GET", `?chainId=${chainId}`),
    enable: (input: { chainId: number; passphrase: string; budgetWei: string; maxTxWei: string; durationMs: number }) =>
      call<{ status: AutopayStatus; sessionId: string }>("POST", "/enable", input),
    disable: (chainId: number) => call<AutopayStatus>("POST", "/disable", { chainId }),
    results: (chainId: number, limit = 10) =>
      call<{ results: AutopayReport[] }>("GET", `/results?chainId=${chainId}&limit=${limit}`).then((r) => r.results),
    revealChallenge: (chainId: number) =>
      call<{ challengeId: string; message: string; expiresAt: number }>("POST", "/reveal/challenge", { chainId }),
    reveal: (challengeId: string, signature: `0x${string}`, passphrase: string) =>
      call<{ address: string; privateKey: `0x${string}` }>("POST", "/reveal", { challengeId, signature, passphrase }),
    withdraw: (chainId: number, passphrase: string) => call<{ txHash: `0x${string}` }>("POST", "/withdraw", { chainId, passphrase }),
  };
}
