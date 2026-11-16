import { request } from "./apiClient";
import type { Settings } from "../types";
export const settingsService = {
  get: () => request<Settings>("/api/settings"),
  update: (body: Partial<Settings>) =>
    request<Settings>("/api/settings", "PATCH", body),
  action: (action: "delete-chats" | "clear-transactions") =>
    request<{ success: boolean }>("/api/settings/actions", "POST", { action }),
};
