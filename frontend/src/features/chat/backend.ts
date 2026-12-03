import type { ChatAttachment, Conversation, Message, MessageContent } from "../../types";
import { request } from "../../services/apiClient";
import { getAutopaySessionId } from "../autopay/sessionId";
import { ChatRequestError, type RealtimeClient, type ServerMessage } from "../realtime/socket";

/** What the chat page needs from a backend (the API host over its WebSocket; stubs in tests). */
export interface ChatBackend {
  readonly supportsAutopay?: boolean;
  list(): Promise<Conversation[]>;
  create(): Promise<Conversation>;
  delete(conversationId: string): Promise<void>;
  rename(conversationId: string, title: string): Promise<void>;
  /** Loads one chat's messages. Absent when list() already returns them. */
  history?(conversationId: string): Promise<Message[]>;
  advancedMode?(): Promise<boolean>;
  setAdvancedMode?(enabled: boolean): Promise<boolean>;
  watchWorkflow?(conversationId: string, onChange: (executionMode?: 'wallet' | 'autopay', status?: string) => void): Promise<() => void>;
  watchTrace?(conversationId: string, turnId: string, onEvent: (event: TraceEvent) => void): Promise<() => void>;
  upload?(conversationId: string, file: File, signal: AbortSignal): Promise<string>;
  uploadCapacity?(conversationId: string): Promise<number>;
  discardUpload?(conversationId: string, uploadId: string): Promise<void>;
  /** Sends one message; resolves with the new messages (the user's, then the reply). Abort = stop the reply. */
  send(
    conversationId: string,
    text: string,
    options: {
      signal: AbortSignal; executionMode?: 'wallet' | 'autopay'; uploadId?: string; uploadIds?: readonly string[]; onProgress?: (label: string) => void;
      onAccepted?: (turnId: string, traceAvailable: boolean) => void;
      /** The model named this chat (first completed turn only). */
      onTitled?: (title: string) => void;
      onSeedReview?: (seedWordCount: number) => Promise<boolean>;
      /** Smart Contract Mode toggle. */
      contractMode?: boolean;
      /** Smart Contract Mode action, and pasted contract code (sent next to the text; never shown to the assistant). */
      contractAction?: "generate" | "analyze" | "deploy"; code?: string
    },
  ): Promise<Message[]>;
}

export interface TraceEvent {
  id: number;
  turnId: string;
  kind: string;
  label: string;
  status: 'running' | 'success' | 'warning' | 'failed';
  input?: string;
  output?: string;
  stepIndex?: number;
  ticketId?: string;
  createdAt: number;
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
    case "reviewing":
      return "Reviewing transaction intent";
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

function message(
  role: Message["role"],
  content: MessageContent[],
  at = Date.now(),
  turnId?: string,
  traceAvailable?: boolean,
  attachments?: readonly ChatAttachment[],
  contractArtifactId?: string,
): Message {
  return {
    id: crypto.randomUUID(),
    role,
    content,
    timestamp: new Date(at).toISOString(),
    ...(turnId ? { turnId } : {}),
    ...(traceAvailable ? { traceAvailable } : {}),
    ...(attachments?.length ? { attachments } : {}),
    ...(contractArtifactId ? { contractArtifactId } : {}),
  };
}

/** The reply that ends a chat.send, as the page's message parts. A server-side failure throws (page shows retry). */
function replyContent(final: ServerMessage, warning: string | undefined): MessageContent[] {
  const parts: MessageContent[] = warning ? [{ kind: "warning", text: warning }] : [];
  const text = String(final["text"] ?? final["message"] ?? "");
  switch (final.type) {
    case "chat.answer":
      parts.push(final["status"] === "failed" ? { kind: "error", text } : { kind: "text", text });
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
export function createLiveChatBackend(
  socket: Pick<RealtimeClient, "request" | "onPush" | "onConnection" | "connected">,
  upload?: ChatBackend["upload"],
  uploadManagement?: Pick<ChatBackend, "uploadCapacity" | "discardUpload"> & { onTicketReady?: (id: string, chatId: string, mode: 'wallet' | 'autopay') => void; onSimulationReady?: (id: string, chatId: string) => void },
): ChatBackend {
  const workflowReplies = new Map<string, { workflowId: string; subtaskId: string; questionVersion: number }>();
  const events = uploadManagement;
  // Workflow snapshots can replay results already delivered by a send or an earlier subscription.
  const tickets = new Set<string>();
  const simulations = new Set<string>();
  function ticketReady(id: string, chatId: string, mode: 'wallet' | 'autopay') {
    if (tickets.has(id)) return;
    tickets.add(id);
    events?.onTicketReady?.(id, chatId, mode);
  }
  function simulationReady(id: string, chatId: string) {
    if (simulations.has(id)) return;
    simulations.add(id);
    events?.onSimulationReady?.(id, chatId);
  }
  return {
    supportsAutopay: true,
    ...(upload ? { upload } : {}),
    ...uploadManagement,
    async advancedMode() {
      const reply = await socket.request('chat.settings.get', {});
      return reply['advancedMode'] === true;
    },
    async setAdvancedMode(enabled) {
      const reply = await socket.request('chat.settings.set', { advancedMode: enabled });
      return reply['advancedMode'] === true;
    },
    async watchWorkflow(conversationId, onChange) {
      let stopped = false;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      let revision = '';
      const receive = (msg: ServerMessage) => {
        if (stopped || msg.type !== 'chat.workflow.update' || msg['chatSessionId'] !== conversationId) return;
        const workflow = msg['workflow'] as { workflowId: string; status: string; activeSubtaskId?: string; questionVersion?: number; updatedAt: number; executionMode: 'wallet' | 'autopay'; ticketIds: string[]; simulationIds: string[] } | null;
        if (!workflow) { workflowReplies.delete(conversationId); return; }
        if (workflow.status === 'awaiting_user' && workflow.activeSubtaskId && workflow.questionVersion) workflowReplies.set(conversationId, { workflowId: workflow.workflowId, subtaskId: workflow.activeSubtaskId, questionVersion: workflow.questionVersion });
        else workflowReplies.delete(conversationId);
        const next = `${workflow.workflowId}:${workflow.updatedAt}`;
        if (revision === next) return;
        revision = next;
        for (const id of workflow.simulationIds) simulationReady(id, conversationId);
        for (const id of workflow.ticketIds) ticketReady(id, conversationId, workflow.executionMode);
        onChange(workflow.executionMode, workflow.status);
      };
      const subscribe = async () => receive(await socket.request('chat.workflow.subscribe', { chatSessionId: conversationId }));
      const retry = () => {
        if (stopped) return;
        void subscribe().catch((error: unknown) => {
          if (stopped || (error instanceof ChatRequestError && ['TOKEN_INVALID', 'SESSION_ENDED', 'NOT_AUTHENTICATED'].includes(error.code))) return;
          retryTimer = setTimeout(retry, 1000);
        });
      };
      const removePush = socket.onPush(receive);
      const removeConnection = socket.onConnection((connected) => {
        if (stopped || connected) return;
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(retry, 300);
      });
      try { await subscribe(); } catch (error) { removePush(); removeConnection(); throw error; }
      return () => {
        stopped = true; removePush(); removeConnection();
        if (retryTimer) clearTimeout(retryTimer);
        if (socket.connected) void socket.request('chat.workflow.unsubscribe', { chatSessionId: conversationId }).catch(() => undefined);
      };
    },
    async watchTrace(conversationId, turnId, onEvent) {
      let stopped = false;
      let retryTimer: ReturnType<typeof setTimeout> | undefined;
      const remove = socket.onPush((msg) => {
        if (!stopped && msg.type === 'chat.trace' && msg['turnId'] === turnId) onEvent(msg['event'] as TraceEvent);
      });
      const subscribe = async () => {
        let after = 0;
        while (!stopped) {
          const reply = await socket.request('chat.trace.subscribe', { chatSessionId: conversationId, turnId, after });
          const batch = (reply['events'] ?? []) as TraceEvent[];
          for (const event of batch) if (!stopped) onEvent(event);
          if (batch.length < 500) break;
          after = batch.at(-1)!.id;
        }
      };
      const retry = () => {
        if (stopped) return;
        void subscribe().catch((error: unknown) => {
          if (stopped || (error instanceof ChatRequestError && ['TOKEN_INVALID', 'SESSION_ENDED', 'NOT_AUTHENTICATED'].includes(error.code))) return;
          retryTimer = setTimeout(retry, 1000);
        });
      };
      const removeDisconnect = socket.onConnection((connected) => {
        if (stopped || connected) return;
        if (retryTimer) clearTimeout(retryTimer);
        retryTimer = setTimeout(retry, 300);
      });
      try {
        await subscribe();
      } catch (error) {
        remove();
        removeDisconnect();
        throw error;
      }
      return () => {
        stopped = true;
        remove();
        removeDisconnect();
        if (retryTimer) clearTimeout(retryTimer);
        if (socket.connected) void socket.request('chat.trace.unsubscribe', { turnId }).catch(() => undefined);
      };
    },
    async list() {
      const reply = await socket.request("chat.list", { limit: 50 });
      const chats = (reply["chats"] ?? []) as { chatSessionId: string; title: string | null; messageCount: number; updatedAt?: number }[];
      return chats.map((chat) => ({
        id: chat.chatSessionId,
        title: chat.title ?? NEW_TITLE,
        messages: [],
        messageCount: chat.messageCount,
        updatedAt: chat.updatedAt,
      }));
    },

    async create() {
      const reply = await socket.request("chat.create", {});
      return { id: String(reply["chatSessionId"]), title: NEW_TITLE, messages: [], messageCount: 0, updatedAt: Date.now() };
    },
    async delete(conversationId) {
      await request(`/chat/sessions/${encodeURIComponent(conversationId)}`, "DELETE");
    },
    async rename(conversationId, title) {
      await socket.request("chat.rename", { chatSessionId: conversationId, title });
    },

    async history(conversationId) {
      const reply = await socket.request("chat.history", { chatSessionId: conversationId, limit: 50 });
      const messages = (reply["messages"] ?? []) as { role: Message["role"]; content: string; createdAt: number; turnId?: string; traceAvailable?: boolean; attachments?: ChatAttachment[]; contractArtifactId?: string }[];
      return messages.map((m) => message(m.role, [{ kind: "text", text: m.content }], m.createdAt, m.turnId, m.traceAvailable, m.attachments, m.contractArtifactId));
    },

    async send(conversationId, text, { signal, onProgress, onAccepted, onTitled, onSeedReview, uploadId, uploadIds, executionMode = 'wallet', contractMode, contractAction, code }) {
      const user = message("user", [{ kind: "text", text }]);
      let warning: string | undefined;
      let turnId: string | undefined;
      let traceAvailable = false;
      let seedReviewSent = false;
      // Stop = ask the server to cancel; the turn still ends with its own final reply ("Stopped.").
      let stopSent = false;
      const stop = () => {
        if (!turnId || stopSent) return;
        stopSent = true;
        void socket.request("chat.cancel", { chatSessionId: conversationId, turnId }).catch(() => undefined);
      };
      signal.throwIfAborted();
      signal.addEventListener("abort", stop, { once: true });
      try {
        const autopaySessionId = executionMode === 'autopay' ? getAutopaySessionId() : undefined;
        if (executionMode === 'autopay' && !autopaySessionId) throw new ChatRequestError('AUTOPAY_SESSION_REQUIRED', 'Enable Autopay in Settings → Permissions before using it for this request.');
        const attachmentPayload = uploadIds?.length ? { uploadIds } : uploadId ? { uploadId } : {};
        const final = await socket.request(
          "chat.send",
          {
            chatSessionId: conversationId,
            text,
            executionMode,
            contractMode: contractMode === true,
            ...(contractMode && contractAction ? { contractAction } : {}),
            ...(code !== undefined ? { code } : {}),
            ...attachmentPayload,
            ...(workflowReplies.has(conversationId)
              ? { workflowReply: workflowReplies.get(conversationId) }
              : {}),
            ...(autopaySessionId ? { autopaySessionId } : {}),
          },
          {
            isFinal: (m) => FINAL.has(m.type),
            onMessage: (m) => {
              if (m.type === "chat.accepted" && typeof m.turnId === "string") {
                turnId = m.turnId;
                traceAvailable = m["advancedMode"] === true;
                onAccepted?.(turnId, traceAvailable);
                if (signal.aborted) stop();
              } else if (m.type === "chat.status") {
                const event = m["event"] as Record<string, unknown>;
                if (event?.type === 'ticket_ready' && typeof event.ticketId === 'string') ticketReady(event.ticketId, conversationId, event.executionMode === 'autopay' ? 'autopay' : 'wallet');
                if (event?.type === 'simulation_ready' && typeof event.simulationId === 'string') simulationReady(event.simulationId, conversationId);
                const label = progressLabel(event);
                if (label) onProgress?.(label);
              } else if (m.type === "chat.titled" && typeof m["title"] === "string") {
                onTitled?.(m["title"]);
              } else if (m.type === "chat.warning") {
                warning = String(m["message"]);
              } else if (m.type === 'chat.seed_review' && !seedReviewSent && typeof m.turnId === 'string') {
                seedReviewSent = true;
                const reviewTurnId = m.turnId;
                void (async () => {
                  const approved = await onSeedReview?.(Number(m['seedWordCount'])) ?? false;
                  await socket.request('chat.seed_review', { chatSessionId: conversationId, turnId: reviewTurnId, approved });
                })().catch(() => undefined);
              }
            },
          },
        );
        // A contract generated in this turn: the app renders its report card under the reply, from the stored
        // artifact, so the results shown are the tools' own and not the model's retelling of them.
        const artifactId = typeof final["contractArtifactId"] === "string" ? final["contractArtifactId"] : undefined;
        const savedUser = final.type === 'chat.blocked' && typeof final['historyText'] === 'string'
          ? message('user', [{ kind: 'text', text: final['historyText'] }]) : user;
        return [savedUser, message("assistant", replyContent(final, warning), Date.now(), turnId, traceAvailable, undefined, artifactId)];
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
