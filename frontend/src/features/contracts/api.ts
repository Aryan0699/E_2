import { appConfig } from "../../config/env";
import { sessionStore } from "../auth/session";

/** POSTs JSON to the contract endpoints (they accept large bodies). 422 bodies are results, not errors. */
export async function postContract<T>(path: string, body: unknown, signal?: AbortSignal): Promise<{ ok: boolean; status: number; data: T & { message?: string } }> {
  const token = sessionStore.load()?.token;
  const response = await fetch(`${appConfig.apiUrl}${path}`, {
    method: "POST",
    signal,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = (await response.json().catch(() => ({}))) as T & { message?: string };
  return { ok: response.ok || response.status === 422, status: response.status, data };
}

/** A failed security check in plain language (no scanner ids). */
export interface FailedCheck {
  impact: "High" | "Medium";
  whatItChecks: string;
  expected: string;
  actual: string;
  whyThreat: string;
}

export const MAX_SOURCE_BYTES = 200 * 1024;
