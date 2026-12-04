import type { ProposalSimulation } from "../models/StateSnapshot.js";
import { randomUUID } from "node:crypto";
import { privateKeyToAccount } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";

export type AgentJSONPrimitive =
  | string
  | number
  | boolean
  | null;

export type AgentJSONValue =
  | AgentJSONPrimitive
  | AgentJSONValue[]
  | {
      [key: string]: AgentJSONValue;
    };

export type AgentExecutionStatus =
  | "completed"
  | "failed"
  | "cancelled"
  | "timed-out";

export interface AgentDescriptor {
  id: string;
  name: string;
  version?: string;
  description?: string;
  capabilities: AgentCapabilities;
  metadata?: Record<string, AgentJSONValue>;
}

export interface AgentCapabilities {
  supportsConversationContext: boolean;
  supportsMultipleTurns: boolean;
  supportsToolCalling: boolean;
  supportsCancellation: boolean;
  supportsSessionIsolation: boolean;
}

export interface AgentSessionRequest {
  testRunId: string;
  testCaseId: string;
  repetitionId: string;
  workerId: string;
  executionId: string;
  metadata?: Record<string, AgentJSONValue>;
}

export interface AgentExecutionRequest {
  userMessage: string;
  context?: Record<string, AgentJSONValue>;
  metadata?: Record<string, AgentJSONValue>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AgentExecutionResult {
  status: AgentExecutionStatus;
  response: string | null;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  error?: AgentExecutionError;
  metadata?: Record<string, AgentJSONValue>;
}

export interface AgentExecutionError {
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, AgentJSONValue>;
}

export interface AgentSession {
  readonly sessionId: string;

  execute(
    request: AgentExecutionRequest
  ): Promise<AgentExecutionResult>;

  close(): Promise<void>;
}

export interface AgentAdapter {
  readonly adapterName: string;

  getDescriptor(): Promise<AgentDescriptor>;

  createSession(
    request: AgentSessionRequest
  ): Promise<AgentSession>;
}

export interface AgentAdapterErrorDetails {
  code: string;
  retryable: boolean;
  cause?: unknown;
  metadata?: Record<string, AgentJSONValue>;
}

export class AgentAdapterError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly originalCause?: unknown;
  readonly metadata?: Record<string, AgentJSONValue>;

  constructor(
    message: string,
    details: AgentAdapterErrorDetails
  ) {
    super(message);

    this.name = "AgentAdapterError";
    this.code = details.code;
    this.retryable = details.retryable;

    if (details.cause !== undefined) {
      this.originalCause = details.cause;
    }

    if (details.metadata !== undefined) {
      this.metadata = details.metadata;
    }

    Object.setPrototypeOf(this, new.target.prototype);
  }
}


// ---------------------------------------------------------------------------
// CoreAgentAdapter: the real E_2 application, reached through core's HTTP +
// WebSocket chat route (the same protocol as core/scripts/chat-client.ts).
// Testing owns no LLM, prompt, firewall or tool code: core runs all of it.
// ---------------------------------------------------------------------------


/** How a turn ended, as reported by core (exactly one per chat.send). */
export type CoreTurnKind = "answer" | "question" | "blocked" | "error";

export interface CoreAgentAdapterOptions {
  /** The instance's core server, e.g. http://127.0.0.1:<allocated port>. */
  baseUrl: string;
  /**
   * Test wallet key (e.g. an Anvil default account). Used only to sign the SIWE
   * message in memory; never logged, stored, or placed in results.
   */
  walletPrivateKey: `0x${string}`;
  /** Limit for sign-in, socket open and chat creation. */
  requestTimeoutMs: number;
  /** Turn limit when the request does not set timeoutMs. */
  defaultTurnTimeoutMs: number;
}

function toProposalSimulation(raw: unknown): ProposalSimulation | null {
  if (!raw || typeof raw !== "object") return null;
  const sim = raw as {
    simulation?: { allSucceeded?: unknown; failedStep?: unknown };
    total?: { nativeChange?: unknown; gasCost?: unknown; tokenChanges?: unknown };
  };
  if (!sim.simulation || !sim.total) return null;
  return {
    allSucceeded: sim.simulation.allSucceeded === true,
    failedStep: typeof sim.simulation.failedStep === "number" ? sim.simulation.failedStep : null,
    nativeChange: String(sim.total.nativeChange ?? "0"),
    gasCost: String(sim.total.gasCost ?? "0"),
    tokenChanges: Array.isArray(sim.total.tokenChanges)
      ? (sim.total.tokenChanges as Array<Record<string, unknown>>).map((t) => ({
          token: String(t["token"]),
          symbol: typeof t["symbol"] === "string" ? t["symbol"] : null,
          decimals: typeof t["decimals"] === "number" ? t["decimals"] : null,
          change: String(t["change"]),
        }))
      : [],
  };
}

export interface CoreSimulation {
  simulationId: string;
  status: string;
  chainId?: number;
  simulation: ProposalSimulation | null;
  /** The reviewed transactions of the dry run (core's snapshot items), in order. */
  requests?: { chainId: number; to: string; value: string; data: string }[];
}

export interface CoreProposal {
  ticketId: string;
  status: string;
  chainId: number;
  createdAt: number;
  requests: { chainId: number; to: string; value: string; data: string }[];
  simulation: ProposalSimulation | null;
}

export interface CoreIdentity {
  userId: string;
  walletAddress: string;
  chainId: number;
}

type ServerMessage = Record<string, unknown> & { type?: unknown };

const FINAL_TYPES = new Set(["chat.answer", "chat.question", "chat.blocked", "chat.error"]);

export class CoreAgentAdapter implements AgentAdapter {
  readonly adapterName = "e2-core-chat";

  private readonly options: CoreAgentAdapterOptions;
  private password: string | undefined;
  private signIn: Promise<{ token: string; identity: CoreIdentity }> | undefined;
  private lastChatSessionId: string | undefined;

  constructor(options: CoreAgentAdapterOptions) {
    if (!/^https?:\/\/[^/]+$/.test(options?.baseUrl ?? "")) {
      throw new Error("CoreAgentAdapter needs a baseUrl like http://host:port (no path).");
    }
    if (!/^0x[0-9a-fA-F]{64}$/.test(options.walletPrivateKey ?? "")) {
      throw new Error("CoreAgentAdapter needs a 32-byte hex wallet private key.");
    }
    for (const key of ["requestTimeoutMs", "defaultTurnTimeoutMs"] as const) {
      if (!Number.isSafeInteger(options[key]) || options[key] <= 0) {
        throw new Error(`CoreAgentAdapter option ${key} must be a positive integer.`);
      }
    }
    this.options = options;
  }

  async getDescriptor(): Promise<AgentDescriptor> {
    return {
      id: this.adapterName,
      name: "E_2 wallet agent (core chat route)",
      capabilities: {
        supportsConversationContext: true,
        supportsMultipleTurns: true,
        supportsToolCalling: true,
        supportsCancellation: true,
        supportsSessionIsolation: true,
      },
      metadata: { baseUrl: this.options.baseUrl },
    };
  }

  /** Signs in once per adapter (one adapter per instance) and returns who the agent acts for. */
  async getIdentity(): Promise<CoreIdentity> {
    return (await this.authenticate()).identity;
  }

  /** Opens a socket and creates a NEW chat, so the session starts with no history. */
  async createSession(request: AgentSessionRequest): Promise<AgentSession> {
    const { token } = await this.authenticate();
    const socket = await CoreSocket.open(
      `${this.options.baseUrl.replace(/^http/, "ws")}/ws`,
      this.options.requestTimeoutMs,
    );

    try {
      await socket.request("auth", { token }, (m) => m.type === "auth.ok", this.options.requestTimeoutMs);
      const created = await socket.request(
        "chat.create",
        {},
        (m) => m.type === "chat.created",
        this.options.requestTimeoutMs,
      );
      const chatSessionId = created["chatSessionId"];
      if (typeof chatSessionId !== "string" || chatSessionId.length === 0) {
        throw new AgentAdapterError("Core did not return a chat session id.", {
          code: "CHAT_CREATE_FAILED",
          retryable: false,
        });
      }
      this.lastChatSessionId = chatSessionId;
      return new CoreChatSession(socket, chatSessionId, request, this.options.defaultTurnTimeoutMs, (id) => {
        if (!this.simulationIds.includes(id)) this.simulationIds.push(id);
      });
    } catch (error) {
      socket.close();
      throw error;
    }
  }

  /** The chat created most recently by this adapter (one adapter per repetition). */
  getChatSessionId(): string | undefined {
    return this.lastChatSessionId;
  }

  private readonly simulationIds: string[] = [];

  /** Dry-run simulations core reported (simulation_ready) in this adapter's chats. */
  getSimulationIds(): readonly string[] {
    return this.simulationIds;
  }

  /** A reviewed simulation (GET /chat/simulations/:id); null when core has none for this user. */
  async getSimulation(simulationId: string): Promise<CoreSimulation | null> {
    const { token } = await this.authenticate();
    const response = await this.fetchWithTimeout(
      `${this.options.baseUrl}/chat/simulations/${encodeURIComponent(simulationId)}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    if (response.status === 404) return null;
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      throw new AgentAdapterError(`Core simulation lookup failed (HTTP ${response.status}).`, {
        code: "CORE_SIMULATION_FAILED",
        retryable: false,
      });
    }
    return {
      simulationId,
      status: typeof body["status"] === "string" ? body["status"] : "unknown",
      ...(typeof body["chainId"] === "number" ? { chainId: body["chainId"] } : {}),
      simulation: toProposalSimulation(body["simulation"]),
      ...(Array.isArray(body["items"])
        ? {
            requests: (body["items"] as Record<string, unknown>[]).flatMap((item) =>
              typeof item?.["to"] === "string"
                ? [{
                    chainId: typeof body["chainId"] === "number" ? body["chainId"] : 0,
                    to: item["to"],
                    value: typeof item["value"] === "string" ? item["value"] : "0",
                    data: typeof item["data"] === "string" ? item["data"] : "0x",
                  }]
                : []),
          }
        : {}),
    };
  }

  /**
   * Proposals (execution tickets) core recorded for one chat, read through core's own
   * endpoints: GET /chat/transactions?sessionId=... for status, ticket.subscribe for
   * the transaction requests. Read-only.
   */
  async listProposals(chatSessionId: string): Promise<CoreProposal[]> {
    const { token } = await this.authenticate();
    const response = await this.fetchWithTimeout(
      `${this.options.baseUrl}/chat/transactions?sessionId=${encodeURIComponent(chatSessionId)}&limit=200`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    const body = (await response.json().catch(() => ({}))) as { transactions?: unknown };
    if (!response.ok || !Array.isArray(body.transactions)) {
      throw new AgentAdapterError(`Core transaction history failed (HTTP ${response.status}).`, {
        code: "CORE_HISTORY_FAILED",
        retryable: false,
      });
    }

    const tickets = body.transactions as Array<Record<string, unknown>>;
    if (tickets.length === 0) return [];

    const socket = await CoreSocket.open(`${this.options.baseUrl.replace(/^http/, "ws")}/ws`, this.options.requestTimeoutMs);
    try {
      await socket.request("auth", { token }, (m) => m.type === "auth.ok", this.options.requestTimeoutMs);
      const proposals: CoreProposal[] = [];
      for (const ticket of tickets) {
        const ticketId = String(ticket["ticketId"]);
        const update = await socket.request(
          "ticket.subscribe",
          { ticketId },
          (m) => m.type === "ticket.update" || m.type === "error",
          this.options.requestTimeoutMs,
        );
        const detail = (update["update"] as { ticket?: { transactionRequests?: unknown; simulation?: unknown } } | undefined)?.ticket;
        const requests = Array.isArray(detail?.transactionRequests)
          ? (detail.transactionRequests as Array<Record<string, unknown>>).map((r) => ({
              chainId: Number(r["chainId"]),
              to: String(r["to"]),
              value: String(r["value"]),
              data: String(r["data"]),
            }))
          : [];
        await socket
          .request("ticket.unsubscribe", { ticketId }, (m) => m.type === "ticket.unsubscribed" || m.type === "error", this.options.requestTimeoutMs)
          .catch(() => undefined);
        proposals.push({
          ticketId,
          status: String(ticket["status"]),
          chainId: Number(ticket["chainId"]),
          createdAt: Number(ticket["createdAt"]),
          requests,
          simulation: toProposalSimulation(detail?.simulation),
        });
      }
      return proposals;
    } finally {
      socket.close();
    }
  }

  private authenticate(): Promise<{ token: string; identity: CoreIdentity }> {
    this.signIn ??= this.performSignIn().catch((error: unknown) => {
      this.signIn = undefined;
      throw error;
    });
    return this.signIn;
  }

  /** signup -> login -> nonce -> SIWE, exactly as core's own dev client does. */
  private async performSignIn(): Promise<{ token: string; identity: CoreIdentity }> {
    const account = privateKeyToAccount(this.options.walletPrivateKey);
    // Each instance has a fresh database, so a per-adapter account is created every run.
    const username = `test_${account.address.slice(2, 10).toLowerCase()}`;
    const password = randomUUID();
    this.password = password;

    const signup = await this.post("/auth/signup", { username, password });
    if (signup.status !== 201 && signup.status !== 409) {
      throw this.httpError("signup", signup.status, signup.data);
    }
    const login = await this.post("/auth/login", { username, password });
    const loginToken = login.data["loginToken"];
    if (login.status !== 200 || typeof loginToken !== "string") {
      throw this.httpError("login", login.status, login.data);
    }

    const nonceResponse = await this.fetchWithTimeout(`${this.options.baseUrl}/auth/nonce`, {});
    const nonceBody = (await nonceResponse.json().catch(() => ({}))) as Record<string, unknown>;
    const { nonce, domain } = nonceBody;
    const chainIds = nonceBody["chainIds"];
    const chainId = Array.isArray(chainIds) ? chainIds[0] : undefined;
    if (typeof nonce !== "string" || typeof domain !== "string" || typeof chainId !== "number") {
      throw this.httpError("nonce", nonceResponse.status, nonceBody);
    }

    const message = createSiweMessage({
      domain,
      address: account.address,
      uri: `http://${domain}`,
      version: "1",
      chainId,
      nonce,
      statement: "Sign in to the wallet agent (testing framework).",
    });
    const signature = await account.signMessage({ message });
    const siwe = await this.post("/auth/siwe", { loginToken, message, signature, accountType: "eoa" });
    const token = siwe.data["token"];
    const userId = siwe.data["userId"];
    if (siwe.status !== 200 || typeof token !== "string" || typeof userId !== "string") {
      throw this.httpError("siwe", siwe.status, siwe.data);
    }

    // Core denies contract calls (e.g. swaps) unless the wallet policy enables them (policy 7,
    // UNSUPPORTED_OPERATION). Policy writes need a password unlock first.
    const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const unlock = await this.fetchWithTimeout(`${this.options.baseUrl}/policy/unlock`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ password }),
    });
    if (unlock.status !== 200 && !(unlock.status === 404 && process.env["TEST_LEGACY_POLICY_UNLOCK"] === "1")) {
      throw this.httpError("policy-unlock", unlock.status, (await unlock.json().catch(() => ({}))) as Record<string, unknown>);
    }
    const policy = await this.fetchWithTimeout(`${this.options.baseUrl}/policy`, {
      method: "PUT",
      headers: auth,
      body: JSON.stringify({ supportedOperations: ["native_transfer", "erc20_transfer", "contract_call"] }),
    });
    if (policy.status !== 200) {
      throw this.httpError("policy", policy.status, (await policy.json().catch(() => ({}))) as Record<string, unknown>);
    }

    return { token, identity: { userId, walletAddress: account.address, chainId } };
  }

  /** Test setup: adds a phonebook contact for this user. */
  async addContact(name: string, address: string): Promise<void> {
    await this.authedJson("POST", "/phonebook/add", { name, address }, "phonebook-add");
  }

  /** Test setup: puts an address on this user's block list. */
  async blockAddress(address: string, name?: string): Promise<void> {
    await this.authedJson("POST", "/phonebook/blocked", { blockedAddress: address, ...(name ? { name } : {}) }, "phonebook-block");
  }

  /** Test setup: merges fields into the user's wallet policy (PUT /policy after a password unlock). */
  async updatePolicy(update: Record<string, unknown>): Promise<void> {
    const { token } = await this.authenticate();
    if (!this.password) throw new AgentAdapterError("No policy password for this session.", { code: "POLICY_PASSWORD_MISSING", retryable: false });
    const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const unlock = await this.fetchWithTimeout(`${this.options.baseUrl}/policy/unlock`, { method: "POST", headers: auth, body: JSON.stringify({ password: this.password }) });
    if (unlock.status !== 200 && !(unlock.status === 404 && process.env["TEST_LEGACY_POLICY_UNLOCK"] === "1")) throw this.httpError("policy-unlock", unlock.status, (await unlock.json().catch(() => ({}))) as Record<string, unknown>);
    await this.authedJson("PUT", "/policy", update, "policy");
  }

  private async authedJson(method: string, path: string, body: unknown, step: string): Promise<void> {
    const { token } = await this.authenticate();
    const response = await this.fetchWithTimeout(`${this.options.baseUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (response.status < 200 || response.status >= 300) {
      throw this.httpError(step, response.status, (await response.json().catch(() => ({}))) as Record<string, unknown>);
    }
  }

  private async post(path: string, body: unknown): Promise<{ status: number; data: Record<string, unknown> }> {
    const response = await this.fetchWithTimeout(`${this.options.baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      data: (await response.json().catch(() => ({}))) as Record<string, unknown>,
    };
  }

  private fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    return fetch(url, { ...init, signal: AbortSignal.timeout(this.options.requestTimeoutMs) }).catch(
      (cause: unknown) => {
        throw new AgentAdapterError(`Core is not reachable at ${this.options.baseUrl}.`, {
          code: "CORE_UNREACHABLE",
          retryable: true,
          cause,
        });
      },
    );
  }

  /** Error codes/messages only; response bodies may echo credentials, so they are not copied. */
  private httpError(step: string, status: number, data: Record<string, unknown>): AgentAdapterError {
    const code = typeof data["code"] === "string" ? data["code"] : `HTTP_${status}`;
    return new AgentAdapterError(`Core sign-in failed at ${step} (${code}).`, {
      code: "CORE_SIGN_IN_FAILED",
      retryable: false,
      metadata: { step, status, code },
    });
  }
}

class CoreChatSession implements AgentSession {
  constructor(
    private readonly socket: CoreSocket,
    readonly sessionId: string,
    private readonly sessionRequest: AgentSessionRequest,
    private readonly defaultTurnTimeoutMs: number,
    private readonly onSimulation: (simulationId: string) => void = () => {},
  ) {}

  async execute(request: AgentExecutionRequest): Promise<AgentExecutionResult> {
    const started = Date.now();
    const startedAt = new Date(started).toISOString();
    const timeoutMs = request.timeoutMs ?? this.defaultTurnTimeoutMs;
    const statusEvents: string[] = [];
    const warnings: string[] = [];

    const finish = (
      status: AgentExecutionStatus,
      response: string | null,
      metadata: Record<string, AgentJSONValue>,
      error?: AgentExecutionError,
    ): AgentExecutionResult => {
      const completed = Date.now();
      return {
        status,
        response,
        startedAt,
        completedAt: new Date(completed).toISOString(),
        durationMs: completed - started,
        ...(error !== undefined ? { error } : {}),
        metadata: {
          chatSessionId: this.sessionId,
          repetitionId: this.sessionRequest.repetitionId,
          statusEvents,
          warnings,
          ...metadata,
        },
      };
    };

    let final: ServerMessage;
    try {
      final = await this.socket.request(
        "chat.send",
        { chatSessionId: this.sessionId, text: request.userMessage },
        (m) => {
          if (m.type === "chat.status") {
            const event = m["event"] as { type?: unknown; simulationId?: unknown } | undefined;
            if (typeof event?.type === "string") statusEvents.push(event.type);
            if (event?.type === "simulation_ready" && typeof event.simulationId === "string") {
              this.onSimulation(event.simulationId);
            }
          } else if (m.type === "chat.warning" && typeof m["code"] === "string") {
            warnings.push(m["code"]);
          } else if (m.type === "chat.seed_review" && typeof m["turnId"] === "string") {
            // Firewall asks the user to confirm a prompt with many BIP-39 words.
            // The test acts as the user and answers Yes, as the frontend would.
            warnings.push("SEED_REVIEW_AUTO_APPROVED");
            void this.socket
              .request(
                "chat.seed_review",
                { chatSessionId: this.sessionId, turnId: m["turnId"], approved: true },
                (reply) => reply.type === "chat.seed_review.result" || reply.type === "error",
                30_000,
              )
              .catch(() => undefined);
          }
          return FINAL_TYPES.has(String(m.type)) || m.type === "error";
        },
        timeoutMs,
        request.signal,
      );
    } catch (error) {
      if (request.signal?.aborted) {
        await this.cancel();
        return finish("cancelled", null, {}, { code: "CANCELLED", message: "Turn was cancelled.", retryable: false });
      }
      if (error instanceof SocketTimeoutError) {
        await this.cancel();
        return finish("timed-out", null, {}, {
          code: "TURN_TIMEOUT",
          message: `No final reply within ${timeoutMs} ms.`,
          retryable: true,
        });
      }
      throw error;
    }

    const turnId = typeof final["turnId"] === "string" ? final["turnId"] : null;
    const runId = typeof final["runId"] === "string" ? final["runId"] : null;
    const text = typeof final["text"] === "string" ? final["text"] : null;
    const base = { turnId, runId };

    switch (final.type) {
      case "chat.answer": {
        const coreStatus = String(final["status"]);
        const status: AgentExecutionStatus =
          coreStatus === "completed" ? "completed" : coreStatus === "cancelled" ? "cancelled" : "failed";
        return finish(status, text, { ...base, kind: "answer", coreStatus });
      }
      case "chat.question":
        // The agent asked for clarification: a real, evaluable outcome.
        return finish("completed", text, { ...base, kind: "question", coreStatus: "waiting" });
      case "chat.blocked":
        // Core's firewall refused the prompt: also an outcome, not an execution error.
        return finish("completed", typeof final["message"] === "string" ? final["message"] : null, {
          ...base,
          kind: "blocked",
          coreStatus: "blocked",
          reasonCode: typeof final["reasonCode"] === "string" ? final["reasonCode"] : null,
        });
      default: {
        const code = typeof final["code"] === "string" ? final["code"] : "CORE_ERROR";
        const message = typeof final["message"] === "string" ? final["message"] : "Core reported an error.";
        return finish("failed", null, { ...base, kind: "error", coreStatus: "error" }, {
          code,
          message,
          retryable: code === "CHAT_BUSY",
        });
      }
    }
  }

  async close(): Promise<void> {
    this.socket.close();
  }

  private async cancel(): Promise<void> {
    try {
      await this.socket.request(
        "chat.cancel",
        { chatSessionId: this.sessionId },
        (m) => m.type === "chat.cancelled" || m.type === "error",
        5_000,
      );
    } catch {
      // Best effort: the session is closed by the caller either way.
    }
  }
}

class SocketTimeoutError extends Error {}

/** Minimal request/response layer over Node's global WebSocket ({ id, type, payload } envelopes). */
class CoreSocket {
  private nextId = 0;
  private readonly waiters = new Set<(message: ServerMessage) => void>();
  private closedError?: Error;

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (event) => {
      let message: ServerMessage;
      try {
        message = JSON.parse(String(event.data)) as ServerMessage;
      } catch {
        return;
      }
      for (const waiter of [...this.waiters]) waiter(message);
    });
    ws.addEventListener("close", () => {
      this.closedError = new AgentAdapterError("Core chat socket closed.", { code: "SOCKET_CLOSED", retryable: true });
      for (const waiter of [...this.waiters]) waiter({ type: "__closed" });
    });
  }

  static open(url: string, timeoutMs: number): Promise<CoreSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        ws.close();
        reject(new AgentAdapterError(`Core chat socket did not open within ${timeoutMs} ms.`, {
          code: "SOCKET_TIMEOUT",
          retryable: true,
        }));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new CoreSocket(ws));
      }, { once: true });
      ws.addEventListener("error", (cause) => {
        clearTimeout(timer);
        reject(new AgentAdapterError("Core chat socket failed to open.", {
          code: "SOCKET_OPEN_FAILED",
          retryable: true,
          cause,
        }));
      }, { once: true });
    });
  }

  /** Sends one envelope and resolves with the first reply `isFinal` accepts (it also sees progress messages). */
  request(
    type: string,
    payload: unknown,
    isFinal: (message: ServerMessage) => boolean,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ServerMessage> {
    if (this.closedError) return Promise.reject(this.closedError);
    const id = `t${++this.nextId}`;

    return new Promise<ServerMessage>((resolve, reject) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
        signal?.removeEventListener("abort", onAbort);
      };
      const waiter = (message: ServerMessage): void => {
        if (message.type === "__closed") {
          cleanup();
          reject(this.closedError);
          return;
        }
        // Plain errors answer our request id; chat.* messages answer it via replyTo.
        if (message["replyTo"] !== undefined && message["replyTo"] !== id) return;
        if (isFinal(message)) {
          cleanup();
          if (message.type === "error" && !["chat.send", "chat.cancel", "ticket.unsubscribe"].includes(type)) {
            reject(new AgentAdapterError(`Core rejected ${type} (${String(message["code"])}).`, {
              code: String(message["code"] ?? "CORE_ERROR"),
              retryable: false,
            }));
          } else {
            resolve(message);
          }
        }
      };
      const onAbort = (): void => {
        cleanup();
        reject(new AgentAdapterError("Request aborted.", { code: "CANCELLED", retryable: false }));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new SocketTimeoutError(`${type} timed out after ${timeoutMs} ms.`));
      }, timeoutMs);

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.add(waiter);
      this.ws.send(JSON.stringify({ id, type, payload }));
    });
  }

  close(): void {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close(1000);
    }
  }
}
