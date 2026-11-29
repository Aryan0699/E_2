import { FINAL_STATUSES, type TicketUpdate } from "../execution/types";

/**
 * The API host's WebSocket (core: src/http/ws), shared by everything live on the page. Protocol:
 *
 *   → { id, type: "auth", payload: { token } }                 first message on every connection
 *   ← { type: "auth.ok", replyTo }
 *   → { id, type: "ticket.subscribe", payload: { ticketId } }
 *   ← { type: "ticket.update", replyTo?, ticketId, update }    current state at once, then every change
 *   → { id, type: "ticket.unsubscribe", payload: { ticketId } }
 *   ← { type: "error", replyTo?, code, message }
 *
 * Close 4401 / 4410: the token is no longer valid; the user must sign in again (no reconnect).
 */

/** The browser WebSocket's surface this client uses (a test passes a fake). */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export interface TicketSubscriber {
  onUpdate(update: TicketUpdate): void;
  /** The server refused this subscription (e.g. TICKET_NOT_FOUND). No more updates follow. */
  onError(code: string): void;
}

export interface SubmittedStepRef {
  readonly ticketId: string;
  readonly stepIndex: number;
}

export interface RealtimeClientOptions {
  readonly url: string;
  /** The current session token, or undefined when signed out. */
  readonly getToken: () => string | undefined;
  /** The token was refused or the session ended: sign in again. */
  readonly onAuthLost?: (code: string) => void;
  readonly createSocket?: (url: string) => SocketLike;
  /** First reconnect delay; doubles up to `maxRetryMs`. */
  readonly retryMs?: number;
  readonly maxRetryMs?: number;
}

export type ServerMessage = { readonly type: string; readonly replyTo?: string } & Record<string, unknown>;

export class ChatRequestError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "ChatRequestError";
  }
}

interface ChatRequestOptions {
  isFinal?: (message: ServerMessage) => boolean;
  onMessage?: (message: ServerMessage) => void;
}

interface PendingChat {
  send?: () => void;
  receive(message: ServerMessage): void;
  reject(error: Error): void;
}

const OPEN = 1;
const AUTH_CLOSE_CODES = new Set([4401, 4410]);
const AUTH_ERROR_CODES = new Set(["NOT_AUTHENTICATED", "TOKEN_INVALID", "TOKEN_EXPIRED", "ACTOR_NOT_ALLOWED"]);

interface TicketEntry {
  readonly subscribers: Set<TicketSubscriber>;
  /** Reached a final status: nothing more will come, so a reconnect does not subscribe again. */
  final: boolean;
}

export class RealtimeClient {
  readonly #options: RealtimeClientOptions;
  readonly #chat = new Map<string, PendingChat>();
  readonly #tickets = new Map<string, TicketEntry>();
  /** Message id of a pending subscribe → its ticket, to route an error reply. */
  readonly #pending = new Map<string, string>();
  readonly #connectionListeners = new Set<(connected: boolean) => void>();
  readonly #pushListeners = new Set<(message: ServerMessage) => void>();
  readonly #verificationReplies = new Map<string, () => void>();
  #submittedListener: ((steps: readonly SubmittedStepRef[], ticketId?: string) => void) | undefined;
  #socket: SocketLike | undefined;
  #authed = false;
  #nextId = 0;
  #retryMs: number;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #stopped = false;

  constructor(options: RealtimeClientOptions) {
    this.#options = options;
    this.#retryMs = options.retryMs ?? 1_000;
  }

  get connected(): boolean {
    return this.#authed;
  }

  request(type: string, payload: unknown, options: ChatRequestOptions = {}): Promise<ServerMessage> {
    const id = `c${++this.#nextId}`;
    return new Promise((resolve, reject) => {
      const pending: PendingChat = {
        send: () => {
          pending.send = undefined;
          try {
            this.#socket!.send(JSON.stringify({ id, type, payload }));
          } catch (error) {
            this.#chat.delete(id);
            reject(error);
          }
        },
        receive: (message) => {
          if (message.type === "error") {
            this.#chat.delete(id);
            reject(new ChatRequestError(String(message.code ?? "ERROR"), String(message.message ?? message.code)));
            return;
          }
          options.onMessage?.(message);
          if (options.isFinal?.(message) ?? true) {
            this.#chat.delete(id);
            resolve(message);
          }
        },
        reject,
      };
      if (!this.#options.getToken()) {
        reject(new ChatRequestError("NOT_AUTHENTICATED", "Sign in first"));
        return;
      }
      this.#stopped = false;
      this.#chat.set(id, pending);
      if (this.#authed) pending.send?.();
      else this.#ensureOpen();
    });
  }

  #failChat(): void {
    for (const pending of this.#chat.values()) {
      pending.reject(new ChatRequestError("DISCONNECTED", "Lost the connection to the server"));
    }
    this.#chat.clear();
  }

  /** Follows one ticket. Returns the function that stops following it. */
  subscribeTicket(ticketId: string, subscriber: TicketSubscriber): () => void {
    this.#stopped = false;
    let entry = this.#tickets.get(ticketId);
    const first = entry === undefined;
    if (!entry) {
      entry = { subscribers: new Set(), final: false };
      this.#tickets.set(ticketId, entry);
    }
    entry.subscribers.add(subscriber);
    if (this.#authed && first) this.#sendSubscribe(ticketId);
    this.#ensureOpen();
    return () => this.#unsubscribe(ticketId, subscriber);
  }

  /** Triggers a bounded on-chain verification check for a submitted step. */
  verifyStep(ticketId: string, stepIndex: number): Promise<void> {
    const id = this.#authed ? this.#send("ticket.verify_step", { ticketId, stepIndex }) : undefined;
    if (!id) return Promise.resolve();
    return new Promise((resolve) => {
      this.#verificationReplies.set(id, () => {
        this.#verificationReplies.delete(id);
        resolve();
      });
    });
  }

  watchSubmitted(listener: (steps: readonly SubmittedStepRef[], ticketId?: string) => void): void {
    this.#submittedListener = listener;
    this.#stopped = false;
    if (this.#authed) this.#send("ticket.watch_submitted", {});
    this.#ensureOpen();
  }

  /** Called with true once signed in on a connection, false when it drops. Returns the function that stops it. */
  onConnection(listener: (connected: boolean) => void): () => void {
    this.#connectionListeners.add(listener);
    listener(this.#authed);
    return () => this.#connectionListeners.delete(listener);
  }

  onPush(listener: (message: ServerMessage) => void): () => void {
    this.#pushListeners.add(listener);
    return () => this.#pushListeners.delete(listener);
  }

  onDisconnect(listener: () => void): () => void {
    return this.onConnection((connected) => { if (!connected) listener(); });
  }

  /** Closes the socket and stops reconnecting (sign-out, page leaving). */
  close(): void {
    this.#stopped = true;
    this.#failChat();
    clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#submittedListener = undefined;
    for (const finish of this.#verificationReplies.values()) finish();
    this.#tickets.clear();
    this.#pending.clear();
    this.#socket?.close(1000, "client closed");
    this.#socket = undefined;
    this.#setAuthed(false);
  }

  #unsubscribe(ticketId: string, subscriber: TicketSubscriber): void {
    const entry = this.#tickets.get(ticketId);
    if (!entry) return;
    entry.subscribers.delete(subscriber);
    if (entry.subscribers.size > 0) return;
    this.#tickets.delete(ticketId);
    if (this.#authed && !entry.final) this.#send("ticket.unsubscribe", { ticketId });
    if (this.#tickets.size === 0 && !this.#submittedListener && this.#chat.size === 0) {
      // Nothing left to follow: close instead of holding a connection open.
      this.#stopped = true;
      clearTimeout(this.#retryTimer);
      this.#retryTimer = undefined;
      this.#socket?.close(1000, "idle");
      this.#socket = undefined;
      this.#setAuthed(false);
    }
  }

  #ensureOpen(): void {
    if (this.#socket || this.#retryTimer !== undefined) return;
    const token = this.#options.getToken();
    if (!token) {
      this.#options.onAuthLost?.("NOT_AUTHENTICATED");
      return;
    }
    const create = this.#options.createSocket ?? ((url: string) => new WebSocket(url) as unknown as SocketLike);
    const socket = create(this.#options.url);
    this.#socket = socket;
    socket.onopen = () => {
      if (this.#socket === socket) this.#send("auth", { token });
    };
    socket.onmessage = (event) => {
      if (this.#socket === socket) this.#onMessage(event.data);
    };
    socket.onerror = () => undefined; // a close event always follows
    socket.onclose = (event) => this.#onClose(socket, event.code);
  }

  #onMessage(data: unknown): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(String(data)) as Record<string, unknown>;
    } catch {
      return;
    }
    if (!message || typeof message.type !== "string") return;
    const replyTo = message["replyTo"];
    // Push events arrive without a request ID, so they bypass the pending request map.
    if (replyTo === undefined) {
      for (const listener of this.#pushListeners) listener(message as ServerMessage);
    }
    if (typeof replyTo === "string") {
      const chat = this.#chat.get(replyTo);
      if (chat && !chat.send) {
        chat.receive(message as ServerMessage);
        if (message.type !== "error" || !AUTH_ERROR_CODES.has(String(message.code))) return;
      }
    }
    if (typeof replyTo === "string" && (message["type"] === "ticket.update" || message["type"] === "error")) {
      this.#verificationReplies.get(replyTo)?.();
    }
    switch (message["type"]) {
      case "auth.ok": {
        this.#retryMs = this.#options.retryMs ?? 1_000;
        this.#setAuthed(true);
        for (const pending of this.#chat.values()) pending.send?.();
        if (this.#submittedListener) this.#send("ticket.watch_submitted", {});
        for (const [ticketId, entry] of this.#tickets) if (!entry.final) this.#sendSubscribe(ticketId);
        return;
      }
      case "ticket.submitted": {
        if (Array.isArray(message["steps"])) {
          this.#submittedListener?.(message["steps"] as SubmittedStepRef[],
            typeof message["ticketId"] === "string" ? message["ticketId"] : undefined);
        }
        return;
      }
      case "ticket.update": {
        const ticketId = String(message["ticketId"]);
        if (typeof message["replyTo"] === "string") this.#pending.delete(message["replyTo"]);
        const entry = this.#tickets.get(ticketId);
        const update = message["update"] as TicketUpdate | undefined;
        if (!entry || !update) return;
        if (FINAL_STATUSES.has(update.ticket.status)) entry.final = true;
        for (const subscriber of [...entry.subscribers]) subscriber.onUpdate(update);
        return;
      }
      case "error": {
        const code = String(message["code"] ?? "ERROR");
        const replyTo = typeof message["replyTo"] === "string" ? message["replyTo"] : undefined;
        if (AUTH_ERROR_CODES.has(code)) {
          this.#failChat();
          this.#options.onAuthLost?.(code);
          return;
        }
        const ticketId = replyTo === undefined ? undefined : this.#pending.get(replyTo);
        if (ticketId === undefined) return;
        this.#pending.delete(replyTo!);
        const entry = this.#tickets.get(ticketId);
        if (!entry) return;
        this.#tickets.delete(ticketId);
        for (const subscriber of [...entry.subscribers]) subscriber.onError(code);
        return;
      }
      default:
        return;
    }
  }

  #onClose(socket: SocketLike, code: number): void {
    if (this.#socket !== socket) return; // an older socket
    this.#socket = undefined;
    this.#failChat();
    this.#pending.clear();
    this.#setAuthed(false);
    for (const finish of this.#verificationReplies.values()) finish();
    if (AUTH_CLOSE_CODES.has(code)) {
      this.#options.onAuthLost?.(code === 4410 ? "SESSION_ENDED" : "TOKEN_INVALID");
      return;
    }
    if (this.#stopped || (this.#tickets.size === 0 && !this.#submittedListener)) return;
    const delay = this.#retryMs;
    this.#retryMs = Math.min(this.#options.maxRetryMs ?? 10_000, this.#retryMs * 2);
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      if (!this.#stopped) this.#ensureOpen();
    }, delay);
  }

  #sendSubscribe(ticketId: string): void {
    const id = this.#send("ticket.subscribe", { ticketId });
    if (id) this.#pending.set(id, ticketId);
  }

  #send(type: string, payload: unknown): string | undefined {
    const socket = this.#socket;
    if (!socket || socket.readyState !== OPEN) return undefined;
    this.#nextId += 1;
    const id = `c${this.#nextId}`;
    socket.send(JSON.stringify({ id, type, payload }));
    return id;
  }

  #setAuthed(value: boolean): void {
    if (this.#authed === value) return;
    this.#authed = value;
    for (const listener of [...this.#connectionListeners]) listener(value);
  }
}
