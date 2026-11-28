import type { SocketLike } from "../realtime/socket";

/**
 * The chat side of the API host's WebSocket (core: src/http/ws/handlers/chat.handlers.ts). Same protocol as the
 * ticket client (features/realtime), on its own connection so neither has to know the other's messages:
 *
 *   → { id, type: "auth", payload: { token } }            first message on every connection
 *   → { id, type: "chat.list" | "chat.create" | "chat.history" | "chat.send" | "chat.cancel", payload }
 *   ← every reply carries replyTo = id; chat.send gets several (accepted, status…, then a final one)
 *   ← { type: "error", replyTo?, code, message }
 *
 * Opens on the first request and again after a drop (no background reconnect: a chat has nothing to resubscribe).
 * Close 4401 / 4410 or an auth error: the token is no longer valid; the user must sign in again.
 */

export type ServerMessage = { readonly type: string; readonly replyTo?: string } & Record<string, unknown>;

export class ChatRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ChatRequestError";
  }
}

export interface ChatSocketOptions {
  readonly url: string;
  /** The current session token, or undefined when signed out. */
  readonly getToken: () => string | undefined;
  /** The token was refused or the session ended: sign in again. */
  readonly onAuthLost?: (code: string) => void;
  readonly createSocket?: (url: string) => SocketLike;
}

interface Pending {
  readonly isFinal: (message: ServerMessage) => boolean;
  readonly onMessage?: (message: ServerMessage) => void;
  resolve(message: ServerMessage): void;
  reject(error: Error): void;
}

const OPEN = 1;
const AUTH_CLOSE_CODES = new Set([4401, 4410]);
const AUTH_ERROR_CODES = new Set(["NOT_AUTHENTICATED", "TOKEN_INVALID", "TOKEN_EXPIRED", "ACTOR_NOT_ALLOWED"]);

export class ChatSocket {
  readonly #options: ChatSocketOptions;
  readonly #pending = new Map<string, Pending>();
  #socket: SocketLike | undefined;
  #ready: Promise<void> | undefined;
  #nextId = 0;
  readonly #pushListeners = new Set<(message: ServerMessage) => void>();
  readonly #disconnectListeners = new Set<() => void>();

  constructor(options: ChatSocketOptions) {
    this.#options = options;
  }

  get connected(): boolean { return this.#socket?.readyState === OPEN; }

  onPush(listener: (message: ServerMessage) => void): () => void {
    this.#pushListeners.add(listener);
    return () => this.#pushListeners.delete(listener);
  }

  onDisconnect(listener: () => void): () => void {
    this.#disconnectListeners.add(listener);
    return () => this.#disconnectListeners.delete(listener);
  }

  /**
   * Sends one message and resolves with the reply for which `isFinal` is true (default: the first reply).
   * Every reply, including the final one, is passed to `onMessage` first. Rejects with ChatRequestError on an
   * `error` reply, or if the connection drops before the final reply.
   */
  async request(
    type: string,
    payload: unknown,
    options: { isFinal?: (message: ServerMessage) => boolean; onMessage?: (message: ServerMessage) => void } = {},
  ): Promise<ServerMessage> {
    await this.#open();
    const socket = this.#socket;
    if (!socket || socket.readyState !== OPEN) throw new ChatRequestError("DISCONNECTED", "Not connected to the server");
    const id = `chat${++this.#nextId}`;
    return new Promise<ServerMessage>((resolve, reject) => {
      this.#pending.set(id, { isFinal: options.isFinal ?? (() => true), onMessage: options.onMessage, resolve, reject });
      socket.send(JSON.stringify({ id, type, payload }));
    });
  }

  /** Closes the socket; pending requests fail. */
  close(): void {
    const socket = this.#socket;
    this.#socket = undefined;
    this.#ready = undefined;
    socket?.close(1000, "client closed");
    this.#failAll(new ChatRequestError("DISCONNECTED", "Connection closed"));
  }

  #open(): Promise<void> {
    if (this.#ready) return this.#ready;
    const token = this.#options.getToken();
    if (!token) {
      this.#options.onAuthLost?.("NOT_AUTHENTICATED");
      return Promise.reject(new ChatRequestError("NOT_AUTHENTICATED", "Sign in first"));
    }
    const create = this.#options.createSocket ?? ((url: string) => new WebSocket(url) as unknown as SocketLike);
    const socket = create(this.#options.url);
    this.#socket = socket;
    this.#ready = new Promise<void>((resolve, reject) => {
      let authed = false;
      socket.onopen = () => socket.send(JSON.stringify({ id: "auth", type: "auth", payload: { token } }));
      socket.onerror = () => undefined; // a close event always follows
      socket.onmessage = (event) => {
        const message = parse(event.data);
        if (!message) return;
        if (!authed) {
          if (message.type === "auth.ok") {
            authed = true;
            resolve();
          } else if (message.type === "error") {
            reject(new ChatRequestError(String(message["code"]), String(message["message"] ?? "Sign-in refused")));
          }
          return;
        }
        this.#route(message);
      };
      socket.onclose = (event) => {
        if (this.#socket === socket) {
          this.#socket = undefined;
          this.#ready = undefined;
        }
        const authLost = AUTH_CLOSE_CODES.has(event.code);
        if (authLost) this.#options.onAuthLost?.(event.code === 4410 ? "SESSION_ENDED" : "TOKEN_INVALID");
        const error = new ChatRequestError(
          authLost ? "TOKEN_INVALID" : "DISCONNECTED",
          authLost ? "Your session ended. Sign in again." : "Lost the connection to the server",
        );
        if (!authed) reject(error);
        this.#failAll(error);
        for (const listener of this.#disconnectListeners) listener();
      };
    });
    // A failed open must not stay cached: the next request tries again.
    this.#ready.catch(() => {
      if (this.#socket === socket) {
        this.#socket = undefined;
        this.#ready = undefined;
      }
    });
    return this.#ready;
  }

  #route(message: ServerMessage): void {
    if (message.type === "error" && AUTH_ERROR_CODES.has(String(message["code"]))) {
      this.#options.onAuthLost?.(String(message["code"]));
    }
    const pending = message.replyTo === undefined ? undefined : this.#pending.get(message.replyTo);
    if (!pending) {
      for (const listener of this.#pushListeners) listener(message);
      return;
    }
    if (message.type === "error") {
      this.#pending.delete(message.replyTo!);
      pending.reject(new ChatRequestError(String(message["code"]), String(message["message"] ?? message["code"])));
      return;
    }
    pending.onMessage?.(message);
    if (pending.isFinal(message)) {
      this.#pending.delete(message.replyTo!);
      pending.resolve(message);
    }
  }

  #failAll(error: Error): void {
    const all = [...this.#pending.values()];
    this.#pending.clear();
    for (const pending of all) pending.reject(error);
  }
}

function parse(data: unknown): ServerMessage | undefined {
  try {
    const value = JSON.parse(String(data)) as unknown;
    return value && typeof value === "object" && typeof (value as { type?: unknown }).type === "string"
      ? (value as ServerMessage)
      : undefined;
  } catch {
    return undefined;
  }
}
