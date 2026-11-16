import { request } from "./apiClient";
import type { Activity } from "../types";
export const activityService = {
  list: () => request<Activity[]>("/api/activity"),
};
