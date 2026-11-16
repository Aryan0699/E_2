import { request } from "./apiClient";
import type { ApiRequestOptions, Wallet } from "../types";
export const walletService = {
  get: (options?: ApiRequestOptions) =>
    request<Wallet>("/api/wallet", "GET", undefined, options),
  connect: () => request<Wallet>("/api/wallet/connect", "POST"),
  disconnect: () => request<Wallet>("/api/wallet/disconnect", "POST"),
  network: (network: string) =>
    request<Wallet>("/api/wallet/network", "PATCH", { network }),
  review: (id: string) =>
    request<{ reviewed: boolean }>(
      `/api/proposals/${encodeURIComponent(id)}/review`,
      "POST",
    ),
  requestSignature: (id: string, key: string) =>
    request<{ success: boolean; text: string; hash?: string }>(
      `/api/proposals/${encodeURIComponent(id)}/sign`,
      "POST",
      undefined,
      { idempotencyKey: key },
    ),
  cancel: (id: string) =>
    request<{ cancelled: boolean }>(
      `/api/proposals/${encodeURIComponent(id)}/cancel`,
      "POST",
    ),
};
