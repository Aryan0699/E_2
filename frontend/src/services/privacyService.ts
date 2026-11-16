import { request } from "./apiClient";
import type { PrivacyState } from "../types";
export interface PrivacyReport {
  generatedAt: string;
  mode: string;
  counts: Record<string, number>;
  retention: string;
  activity: string[];
}
export const privacyService = {
  get: () => request<PrivacyState>("/api/privacy"),
  clear: (action: "clear-local" | "clear-expired") =>
    request<PrivacyState>("/api/privacy/actions", "POST", { action }),
  report: () =>
    request<PrivacyReport>("/api/privacy/actions", "POST", {
      action: "export",
    }),
};
