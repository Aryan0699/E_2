import type { ApiRequestOptions } from "../types";
import { mockRequest } from "../mocks/adapter";
import { appConfig } from "../config/env";
import { sessionStore } from "../features/auth/session";

export const apiMode =
  import.meta.env.VITE_API_MODE === "http" ? "http" : "mock";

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
  if (apiMode === "mock") return mockRequest<T>(path, method, body, options);

  const session = sessionStore.load();
  const envBase = (import.meta.env.VITE_API_BASE_URL || "").replace(/\/+$/, "");
  const base = envBase || appConfig.apiUrl;

  let targetUrl: string;
  if (envBase) {
    targetUrl = `${envBase}${path.startsWith("/") ? path : `/${path}`}`;
  } else {
    const normalizedPath = path.replace(/^\/?api(?=\/|$)/, "");
    const cleanPath = normalizedPath.startsWith("/") ? normalizedPath : `/${normalizedPath}`;
    targetUrl = `${base}${cleanPath}`;
  }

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
