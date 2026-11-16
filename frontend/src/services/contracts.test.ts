import { afterEach, describe, expect, it, vi } from "vitest";
import { mockRequest, simulateFailure } from "../mocks/adapter";
import type {
  Contact,
  Conversation,
  Permission,
  Settings,
  SecurityState,
  ChatResponse,
} from "../types";
describe("mock API integration contracts", () => {
  it("confirms permission updates through its adapter", async () => {
    const p = await mockRequest<Permission>(
      "/api/permissions/read-0",
      "PATCH",
      { value: "task" },
    );
    expect(p.value).toBe("task");
    const list = await mockRequest<Permission[]>(
      "/api/permissions",
      "GET",
      undefined,
    );
    expect(list.find((x) => x.id === "read-0")?.scope).toBe("Current task");
  });
  it("does not save a failed settings mutation and permits retry", async () => {
    const before = await mockRequest<Settings>(
      "/api/settings",
      "GET",
      undefined,
    );
    simulateFailure();
    await expect(
      mockRequest("/api/settings", "PATCH", { gas: "Fast" }),
    ).rejects.toThrow("not saved");
    expect(
      (await mockRequest<Settings>("/api/settings", "GET", undefined)).gas,
    ).toBe(before.gas);
    expect(
      (await mockRequest<Settings>("/api/settings", "PATCH", { gas: "Fast" }))
        .gas,
    ).toBe("Fast");
  });
  it("creates, edits, and deletes a contact", async () => {
    const c = await mockRequest<Contact>("/api/contacts", "POST", {
      name: "Test",
      address: "0x" + "1".repeat(40),
      ens: "",
      network: "Sepolia",
      note: "",
    });
    expect(c.id).toBeTruthy();
    expect(
      (
        await mockRequest<Contact>(`/api/contacts/${c.id}`, "PATCH", {
          name: "Edited",
        })
      ).name,
    ).toBe("Edited");
    await mockRequest(`/api/contacts/${c.id}`, "DELETE", undefined);
    expect(
      (await mockRequest<Contact[]>("/api/contacts", "GET", undefined)).some(
        (v) => v.id === c.id,
      ),
    ).toBe(false);
  });
  it("keeps review and wallet signing separate and blocks while paused", async () => {
    await expect(
      mockRequest("/api/proposals/test/sign", "POST", undefined),
    ).rejects.toThrow("Review");
    await mockRequest("/api/proposals/test/review", "POST", undefined);
    const r = await mockRequest<{ success: boolean; text: string }>(
      "/api/proposals/test/sign",
      "POST",
      undefined,
    );
    expect(r.success).toBe(false);
    expect(r.text).toContain("No transaction");
    expect(
      (
        await mockRequest<SecurityState>("/api/security/pause", "POST", {
          paused: true,
        })
      ).paused,
    ).toBe(true);
    await expect(
      mockRequest("/api/proposals/test/sign", "POST", undefined),
    ).rejects.toThrow("resume");
    await mockRequest("/api/security/pause", "POST", { paused: false });
  });
  it("replays identical idempotency keys without creating duplicate contacts", async () => {
    const options = { idempotencyKey: crypto.randomUUID() };
    const a = await mockRequest<Contact>(
      "/api/contacts",
      "POST",
      { name: "Idempotent" },
      options,
    );
    const b = await mockRequest<Contact>(
      "/api/contacts",
      "POST",
      { name: "Idempotent" },
      options,
    );
    expect(a.id).toBe(b.id);
    await mockRequest(`/api/contacts/${a.id}`, "DELETE", undefined);
  });
  it("cancels an in-flight request without mutation", async () => {
    const controller = new AbortController();
    const p = mockRequest(
      "/api/settings",
      "PATCH",
      { gas: "Economy" },
      { signal: controller.signal },
    );
    controller.abort();
    await expect(p).rejects.toHaveProperty("name", "AbortError");
  });
  it("returns structured proposals and clarification messages", async () => {
    const c = await mockRequest<Conversation>(
      "/api/conversations",
      "POST",
      undefined,
    );
    const r = await mockRequest<ChatResponse>("/api/chat", "POST", {
      conversationId: c.id,
      message: "Send 0.1 ETH to alice.eth",
    });
    expect(r.messages[1].content.some((x) => x.kind === "proposal")).toBe(true);
    const ambiguous = await mockRequest<ChatResponse>("/api/chat", "POST", {
      conversationId: c.id,
      message: "Send ETH",
    });
    expect(ambiguous.messages[1].content[0].kind).toBe("clarification");
  });
  it("exports a sanitized privacy report without protected entity values", async () => {
    const report = await mockRequest<Record<string, unknown>>(
      "/api/privacy/actions",
      "POST",
      { action: "export" },
    );
    expect(report).toHaveProperty("counts");
    expect(JSON.stringify(report)).not.toContain("0x");
  });
  it("runs security fixtures without a transaction result", async () => {
    const result = await mockRequest<{ result: string; details: string }>(
      "/api/security/tests/run",
      "POST",
      { scenarioId: "injection" },
    );
    expect(result.result).toBe("PASS");
    expect(result.details).toContain("No model inference");
  });
});
describe("real HTTP transport", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
  });
  it("switches to HTTP, sends session auth, JSON, cancellation, and idempotency", async () => {
    vi.stubEnv("VITE_API_MODE", "http");
    vi.stubEnv("VITE_API_BASE_URL", "https://backend.example/");
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ value: "session" }), { status: 200 }),
      );
    vi.stubGlobal("fetch", fetchMock);
    vi.resetModules();
    const { request } = await import("./apiClient");
    const controller = new AbortController();
    const r = await request(
      "/api/permissions/read-0",
      "PATCH",
      { value: "session" },
      { signal: controller.signal, idempotencyKey: "retry-key" },
    );
    expect(r).toEqual({ value: "session" });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://backend.example/api/permissions/read-0",
      expect.objectContaining({
        method: "PATCH",
        credentials: "include",
        body: JSON.stringify({ value: "session" }),
        signal: controller.signal,
        headers: expect.objectContaining({ "Idempotency-Key": "retry-key" }),
      }),
    );
  });
  it("surfaces server failures and handles empty delete responses", async () => {
    vi.stubEnv("VITE_API_MODE", "http");
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ message: "Permission denied" }), {
            status: 403,
          }),
        )
        .mockResolvedValueOnce(new Response(null, { status: 204 })),
    );
    vi.resetModules();
    const { request } = await import("./apiClient");
    await expect(request("/api/settings", "PATCH", {})).rejects.toThrow(
      "Permission denied",
    );
    await expect(
      request("/api/contacts/test", "DELETE"),
    ).resolves.toBeUndefined();
  });
});
