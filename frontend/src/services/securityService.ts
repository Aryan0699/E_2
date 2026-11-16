import { request } from "./apiClient";
import type { SecurityState, SecurityResult } from "../types";
export const securityService = {
  get: () => request<SecurityState>("/api/security"),
  pause: (paused: boolean) =>
    request<SecurityState>("/api/security/pause", "POST", { paused }),
  run: (scenarioId: string) =>
    request<SecurityResult>("/api/security/tests/run", "POST", { scenarioId }),
};
