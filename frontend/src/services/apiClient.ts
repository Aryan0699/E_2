import type { ApiRequestOptions } from "../types";
import { mockRequest } from "../mocks/adapter";
export const apiMode =
  import.meta.env.VITE_API_MODE === "http" ? "http" : "mock";
const baseUrl = (import.meta.env.VITE_API_BASE_URL || "").replace(/\/$/, "");
export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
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
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    credentials: "include",
    signal: options.signal,
    headers: {
      Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...(method !== "GET"
        ? { "Idempotency-Key": options.idempotencyKey || crypto.randomUUID() }
        : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const data = await response.json();
      if (typeof data.message === "string") message = data.message;
    } catch {
      /* Preserve HTTP error. */
    }
    throw new ApiError(message, response.status);
  }
  if (response.status === 204) return undefined as T;
  return response.json() as Promise<T>;
}
