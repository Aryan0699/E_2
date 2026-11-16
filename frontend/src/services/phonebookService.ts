import { request } from "./apiClient";
import type { Contact } from "../types";
export const phonebookService = {
  list: () => request<Contact[]>("/api/contacts"),
  create: (body: Omit<Contact, "id">) =>
    request<Contact>("/api/contacts", "POST", body),
  update: (id: string, body: Omit<Contact, "id">) =>
    request<Contact>(`/api/contacts/${encodeURIComponent(id)}`, "PATCH", body),
  remove: (id: string) =>
    request<void>(`/api/contacts/${encodeURIComponent(id)}`, "DELETE"),
};
