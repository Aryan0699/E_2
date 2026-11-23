import type { ApiRequestOptions } from "../types";
import { appConfig } from "../config/env";
import { sessionStore } from "../features/auth/session";

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
    public reason?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export async function request<T>(
  path: string,
  method = "GET",
  body?: unknown,
  options: ApiRequestOptions = {},
): Promise<T> {
  const session = sessionStore.load();
  // Paths are written as "/api/..." or "/..."; the API host lives at appConfig.apiUrl (VITE_API_URL).
  const normalizedPath = path.replace(/^\/?api(?=\/|$)/, "");
  const targetUrl = `${appConfig.apiUrl}${normalizedPath.startsWith("/") ? normalizedPath : `/${normalizedPath}`}`;

  const response = await fetch(targetUrl, {
    method,
    credentials: "include",
    signal: options.signal,
    headers: {
      Accept: "application/json",
      ...(session?.token ? { Authorization: `Bearer ${session.token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(method !== "GET"
        ? { "Idempotency-Key": options.idempotencyKey || crypto.randomUUID() }
        : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    let code: string | undefined;
    let reason: string | undefined;
    try {
      const data = await response.json();
      if (typeof data.reason === "string") {
        reason = data.reason;
        message = data.reason;
      } else if (typeof data.message === "string") {
        message = data.message;
      }
      if (typeof data.code === "string") {
        code = data.code;
      }
    } catch {
      /* Preserve HTTP error. */
    }
    throw new ApiError(message, response.status, code, reason);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}
