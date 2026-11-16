import { request } from "./apiClient";
import type { Permission, PermissionValue, Restrictions } from "../types";
export const permissionsService = {
  list: () => request<Permission[]>("/api/permissions"),
  update: (id: string, value: PermissionValue) =>
    request<Permission>(`/api/permissions/${encodeURIComponent(id)}`, "PATCH", {
      value,
    }),
  restrictions: () => request<Restrictions>("/api/restrictions"),
  updateRestrictions: (body: Restrictions) =>
    request<Restrictions>("/api/restrictions", "PATCH", body),
};
