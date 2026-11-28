import type { Conversation, Message, MessageContent } from "../../types";
import { ChatRequestError, type RealtimeClient, type ServerMessage } from "../realtime/socket";

/** What the chat page needs from a backend (the API host over its WebSocket; stubs in tests). */
export interface ChatBackend {
  list(): Promise<Conversation[]>;
  create(): Promise<Conversation>;
  /** Loads one chat's messages. Absent when list() already returns them. */
  history?(conversationId: string): Promise<Message[]>;
  upload?(conversationId: string, file: File, signal: AbortSignal): Promise<string>;
  /** Sends one message; resolves with the new messages (the user's, then the reply). Abort = stop the reply. */
  send(
    conversationId: string,
    text: string,
    options: { signal: AbortSignal; uploadId?: string; onProgress?: (label: string) => void },
  ): Promise<Message[]>;
}

const NEW_TITLE = "New conversation";
/** A chat.send ends with exactly one of these. */
const FINAL = new Set(["chat.answer", "chat.question", "chat.blocked", "chat.error"]);

/** Progress the server streams while it works (stages only: no prompt text, no tool output). */
export function progressLabel(event: Record<string, unknown>): string | undefined {
  switch (event["type"]) {
    case "extracting_document":
      return "Reading your attachment";
    case "firewall":
      return "Checking your message";
    case "planning":
      return "Planning";
    case "planned":
      return Number(event["steps"]) > 0 ? `Planned ${event["steps"]} step(s)` : "Writing the answer";
    case "step":
      return `Step ${Number(event["index"]) + 1} of ${event["total"]}${event["state"] === "started" ? "" : event["state"] === "failed" ? " failed" : " done"}`;
    case "answering":
      return "Writing the answer";
    case "resumed":
      return "Continuing with your answer";
    case "previous_question_expired":
      return "Previous question expired; starting fresh";
    default:
      return undefined;
  }
}

function message(role: Message["role"], content: MessageContent[], at = Date.now()): Message {
  return { id: crypto.randomUUID(), role, content, timestamp: new Date(at).toISOString() };
}

/** The reply that ends a chat.send, as the page's message parts. A server-side failure throws (page shows retry). */
function replyContent(final: ServerMessage, warning: string | undefined): MessageContent[] {
  const parts: MessageContent[] = warning ? [{ kind: "warning", text: warning }] : [];
  const text = String(final["text"] ?? final["message"] ?? "");
  switch (final.type) {
    case "chat.answer":
      parts.push(final["status"] === "failed" ? { kind: "warning", text } : { kind: "text", text });
      return parts;
    case "chat.question":
      parts.push({ kind: "clarification", text, options: [] });
      return parts;
    case "chat.blocked":
      parts.push({ kind: "warning", text });
      return parts;
    default:
      throw new ChatRequestError(String(final["code"] ?? "CHAT_ERROR"), text || "The assistant could not answer");
  }
}

/** The API host over the WebSocket (VITE_CHAT_MODE=live). Every call is scoped to the signed-in user by the server. */
export function createLiveChatBackend(socket: Pick<RealtimeClient, "request">, upload?: ChatBackend["upload"]): ChatBackend {
  return {
    ...(upload ? { upload } : {}),
    async list() {
      const reply = await socket.request("chat.list", { limit: 50 });
      const chats = (reply["chats"] ?? []) as { chatSessionId: string; title: string | null; messageCount: number }[];
      return chats.map((chat) => ({
        id: chat.chatSessionId,
        title: chat.title ?? NEW_TITLE,
        messages: [],
        messageCount: chat.messageCount,
      }));
    },

    async create() {
      const reply = await socket.request("chat.create", {});
      return { id: String(reply["chatSessionId"]), title: NEW_TITLE, messages: [], messageCount: 0 };
    },

    async history(conversationId) {
      const reply = await socket.request("chat.history", { chatSessionId: conversationId, limit: 50 });
      const messages = (reply["messages"] ?? []) as { role: Message["role"]; content: string; createdAt: number }[];
      return messages.map((m) => message(m.role, [{ kind: "text", text: m.content }], m.createdAt));
    },

    async send(conversationId, text, { signal, onProgress, uploadId }) {
      const user = message("user", [{ kind: "text", text }]);
      let warning: string | undefined;
      // Stop = ask the server to cancel; the turn still ends with its own final reply ("Stopped.").
      let turnId: string | undefined;
      let stopSent = false;
      const stop = () => {
        if (!turnId || stopSent) return;
        stopSent = true;
        void socket.request("chat.cancel", { chatSessionId: conversationId, turnId }).catch(() => undefined);
      };
      signal.throwIfAborted();
      signal.addEventListener("abort", stop, { once: true });
      try {
        const final = await socket.request(
          "chat.send",
          { chatSessionId: conversationId, text, ...(uploadId ? { uploadId } : {}) },
          {
            isFinal: (m) => FINAL.has(m.type),
            onMessage: (m) => {
              if (m.type === "chat.accepted" && typeof m.turnId === "string") {
                turnId = m.turnId;
                if (signal.aborted) stop();
              } else if (m.type === "chat.status") {
                const label = progressLabel(m["event"] as Record<string, unknown>);
                if (label) onProgress?.(label);
              } else if (m.type === "chat.warning") {
                warning = String(m["message"]);
              }
            },
          },
        );
        return [user, message("assistant", replyContent(final, warning))];
      } catch (error) {
        if (error instanceof ChatRequestError && error.code === "DISCONNECTED") {
          throw new ChatRequestError("DELIVERY_UNKNOWN", "Connection lost. Check conversation history for the result.");
        }
        throw error;
      } finally {
        signal.removeEventListener("abort", stop);
      }
    },
  };
}
