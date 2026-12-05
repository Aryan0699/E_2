import { useEffect, useMemo, useRef, useState } from "react";
import { useApp } from "../../app/AppContext";
import { navigateToChat, parseCurrentRoute } from "../../app/router";
import type { Conversation } from "../../types";
import { ChatRequestError } from "../realtime/socket";
import { resolveAttachmentMimeType } from "./attachments";
import type { ChatBackend } from "./backend";
import type { ContractAction } from "../contracts/ContractModeHome";
import { ApiError } from "../../services/apiClient";
import { validateMessageUrls } from "./urlValidation";

// A draft stays out of history until the first prompt needs a server chat ID.
const draft: Conversation = { id: "", title: "New conversation", messages: [] };

/** Upload a turn's files as a group: a failed attempt must not use chat attachment slots. */
export async function uploadChatFiles(backend: ChatBackend, chatId: string, files: readonly File[], signal: AbortSignal): Promise<string[]> {
  if (!backend.upload) throw new Error("Attachments are unavailable");
  const ids: string[] = [];
  try {
    if (backend.uploadCapacity) {
      const remaining = await backend.uploadCapacity(chatId);
      if (files.length > remaining) {
        throw new Error(`Only ${remaining} attachment slot${remaining === 1 ? "" : "s"} remain in this chat`);
      }
    }
    for (const file of files) ids.push(await backend.upload(chatId, file, signal));
    signal.throwIfAborted();
    return ids;
  } catch (error) {
    if (backend.discardUpload) {
      await Promise.allSettled(ids.map((id) => backend.discardUpload!(chatId, id)));
    }
    throw error;
  }
}

/** Smart Contract Mode options for one send. `code` travels in its own field; `displayText` is what the chat shows instead of it. */
export interface ContractSend {
  readonly mode: boolean;
  readonly action?: ContractAction;
  readonly code?: string;
  readonly displayText?: string;
}

interface ChatState {
  error?: string;
  failed?: { text: string; chatId: string; files?: File[]; executionMode: 'wallet' | 'autopay'; contract?: ContractSend };
  pending?: { chatId: string; controller: AbortController; progress: string; turnId?: string; traceAvailable?: boolean };
  seedReview?: { chatId: string; count: number; respond: (approved: boolean) => void };
  autopayEnabled?: boolean;
}

interface ActiveSend {
  controller: AbortController;
  uploading?: boolean;
  respond?: (approved: boolean) => void;
}

export function useChatSession(backend: ChatBackend, visible: boolean, onPromptStart?: (chatId: string) => void) {
  const { route } = useApp();
  const [conversations, setConversations] = useState<Conversation[]>([]),
    [current, setCurrent] = useState<string>(() => {
      const route = parseCurrentRoute();
      return route.view === "chat" && route.chatId ? route.chatId : "";
    }),
    [loading, setLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [states, setStates] = useState<Readonly<Record<string, ChatState>>>({});
  const runningChatIds = useMemo(() => Object.keys(states).filter((id) => id && states[id]?.pending), [states]);
  const { error, failed, pending, seedReview, autopayEnabled = false } = states[current] ?? {};
  function updateChat(chatId: string, patch: Partial<ChatState>) {
    setStates((previous) => ({ ...previous, [chatId]: { ...previous[chatId], ...patch } }));
  }
  const [deleting, setDeleting] = useState(false);
  const deleteInFlight = useRef(false);
  const renamed = useRef(new Set<string>());
  // Chats whose messages are on screen (live: loaded when first opened; mock: always).
  const [loaded, setLoaded] = useState<ReadonlySet<string>>(new Set());
  const active = useRef(new Map<string, ActiveSend>());
  const lastSend = useRef(new Map<string, ActiveSend>());
  const alive = useRef(false);
  const busy = deleting || pending !== undefined;
  const conversation = current ? conversations.find((c) => c.id === current) : draft;
  const canSend = !loading && !!conversation && (!current || !backend.history || loaded.has(current));
  const routeChatId = route.view === "chat" ? route.chatId : undefined;

  async function load(attempt = 1) {
    setLoading(true);
    setListError("");
    try {
      const list = await backend.list();
      if (!alive.current) return;
      // Keep messages already fetched: a list reply carries none, and must not wipe history on screen.
      setConversations((prev) => {
        const existing = new Map(prev.map((c) => [c.id, c]));
        return list.map((c) => {
          const cached = existing.get(c.id);
          return cached ? { ...c, messages: cached.messages } : c;
        });
      });
      const route = parseCurrentRoute();
      const routeChatId = route.view === "chat" ? route.chatId : undefined;
      const targetId =
        (routeChatId && list.some((c) => c.id === routeChatId) ? routeChatId : undefined) ??
        (current && list.some((c) => c.id === current) ? current : undefined) ??
        list[0]?.id ?? "";
      setCurrent(targetId);
      if (route.view === "chat" && route.chatId !== (targetId || undefined)) {
        navigateToChat(targetId || undefined, true);
      }

      setListError("");
      setLoading(false);
    } catch (e) {
      if (!alive.current) return;
      const msg = (e as Error).message;
      if (
        attempt < 4 &&
        (msg.includes("connection") ||
          msg.includes("Not connected") ||
          msg.includes("DISCONNECTED") ||
          msg.includes("WebSocket"))
      ) {
        await new Promise((resolve) => setTimeout(resolve, 600));
        if (alive.current) return load(attempt + 1);
        return;
      }
      setListError(msg);
      setLoading(false);
    }
  }
  useEffect(() => {
    alive.current = true;
    const sends = active.current; // one Map for the component's lifetime, never reassigned
    return () => {
      alive.current = false;
      for (const send of sends.values()) {
        send.respond?.(false);
        if (send.uploading) send.controller.abort();
      }
    };
  }, []);
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void load();
    // The session component is keyed by token.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (!visible || loading) return;
    if (routeChatId && conversations.some((c) => c.id === routeChatId)) {
      setCurrent(routeChatId);
    } else if (!routeChatId) {
      setCurrent("");
    }
  }, [visible, loading, routeChatId, conversations]);
  // Live: fetch a chat's messages the first time it is opened.
  const hasConversation = conversation !== undefined;
  useEffect(() => {
    // Wait until load() has put the chat in the list, or the fetched messages have nowhere to go.
    if (!backend.history || !current || loaded.has(current) || !hasConversation) return;
    let cancelled = false;
    let attempts = 0;
    const fetchHistory = async () => {
      while (attempts < 3 && !cancelled) {
        try {
          attempts++;
          const messages = await backend.history!(current);
          if (cancelled) return;
          setConversations((list) => list.map((c) => (c.id === current ? { ...c, messages } : c)));
          setLoaded((set) => new Set(set).add(current));
          updateChat(current, { error: "" });
          return;
        } catch (e) {
          if (cancelled) return;
          if (attempts < 3) {
            await new Promise((r) => setTimeout(r, 600));
          } else {
            console.warn("Could not load chat history:", e);
            setLoaded((set) => new Set(set).add(current));
            updateChat(current, { error: "Unable to load chat history. Please try again." });
          }
        }
      }
    };
    void fetchHistory();
    return () => {
      cancelled = true;
    };
  }, [backend, current, loaded, hasConversation]);
  // Later subtasks run in the backend after the original chat.send has finished.
  useEffect(() => {
    if (!current || !backend.watchWorkflow || !backend.history) return;
    let stopped = false;
    let stop: (() => void) | undefined;
    let fetching = false;
    let dirty = false;
    const refreshWorkflow = async () => {
      dirty = true;
      if (fetching) return;
      fetching = true;
      try {
        while (dirty && !stopped) {
          dirty = false;
          // The current send supplies its own answer; background refresh must not duplicate it.
          if (active.current.has(current)) break;
          const last = lastSend.current.get(current);
          const messages = await backend.history!(current);
          if (!stopped && !active.current.has(current) && lastSend.current.get(current) === last) {
            setConversations((list) => list.map((c) => c.id === current ? { ...c, messages } : c));
          }
        }
      } catch { /* reconnect snapshots and manual refresh recover history */ }
      finally { fetching = false; }
    };
    void backend.watchWorkflow(current, (mode, status) => {
      if (status === 'awaiting_user' && !active.current.has(current)) updateChat(current, { autopayEnabled: mode === 'autopay' });
      void refreshWorkflow();
    }).then((unsubscribe) => {
      if (stopped) unsubscribe(); else stop = unsubscribe;
    }).catch(() => undefined);
    return () => { stopped = true; stop?.(); };
  }, [backend, current]);

  function openDraft(replace: boolean) {
    setCurrent("");
    updateChat("", { error: "", failed: undefined, autopayEnabled: false });
    if (parseCurrentRoute().view === "chat") navigateToChat(undefined, replace);
  }
  function newChat() {
    if (active.current.has("") || deleteInFlight.current) return;
    openDraft(false);
  }
  async function deleteChat(chatId: string) {
    if (loading || active.current.size > 0 || deleteInFlight.current) return false;
    deleteInFlight.current = true;
    setDeleting(true);
    try {
      let refreshList = false;
      try {
        await backend.delete(chatId);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        if (error.code === "SESSION_HAS_ACTIVE_RUN") {
          throw new Error("Stop the current reply before deleting this chat.");
        }
        if (error.code !== "SESSION_NOT_FOUND") throw error;
        refreshList = true;
      }
      if (!alive.current) return true;
      const remaining = conversations.filter((c) => c.id !== chatId);
      setConversations((list) => list.filter((c) => c.id !== chatId));
      setLoaded((ids) => new Set([...ids].filter((id) => id !== chatId)));
      lastSend.current.delete(chatId);
      setStates((previous) => {
        const rest = { ...previous };
        delete rest[chatId];
        return rest;
      });
      if (conversations[0]?.id === chatId) {
        openDraft(true);
        return true;
      }
      if (current === chatId) {
        const next = remaining[0]?.id;
        setCurrent(next ?? "");
        if (parseCurrentRoute().view === "chat") navigateToChat(next, true);
      }
      if (refreshList) await load();
      return true;
    } finally {
      deleteInFlight.current = false;
      setDeleting(false);
    }
  }
  async function send(text: string, retry: boolean, files?: File[] | File | null, contract?: ContractSend) {
    const fileList = Array.isArray(files) ? files : files ? [files] : [];
    const trimmed = text.trim() || (fileList.length > 0 ? "Summarize this attachment." : "");
    if (!trimmed || active.current.has(current) || deleteInFlight.current || !canSend) return;
    const urlError = validateMessageUrls(trimmed);
    if (urlError) { updateChat(current, { error: urlError }); return false; }
    const controller = new AbortController();
    const run: ActiveSend = { controller };
    active.current.set(current, run);
    lastSend.current.set(current, run);
    const executionMode = retry && failed?.chatId === current ? failed.executionMode ?? 'wallet' : autopayEnabled ? 'autopay' : 'wallet';
    let chatId = current;
    const initialPending = { chatId, controller, progress: "" };
    updateChat(chatId, { pending: initialPending, error: "", failed: undefined });
    function updatePending(patch: Partial<NonNullable<ChatState["pending"]>>) {
      const id = chatId;
      setStates((previous) => {
        const state = previous[id];
        if (state?.pending?.controller !== controller) return previous;
        return { ...previous, [id]: { ...state, pending: { ...state.pending, ...patch } } };
      });
    }
    const setProgress = (progress: string) => updatePending({ progress });
    try {
      if (chatId) onPromptStart?.(chatId);
      const { signal } = controller;
      if (!chatId) {
        // Attachments are scoped to a chat, so allocate the ID before uploading.
        const chat = await backend.create();
        if (!alive.current) return;
        chatId = chat.id;
        active.current.delete("");
        lastSend.current.delete("");
        active.current.set(chatId, run);
        lastSend.current.set(chatId, run);
        updateChat("", { pending: undefined, autopayEnabled: false });
        updateChat(chatId, { pending: { ...initialPending, chatId }, autopayEnabled });
        setLoaded((ids) => new Set(ids).add(chat.id));
        setConversations((list) => [chat, ...list]);
        const route = parseCurrentRoute();
        if (route.view === "chat" && !route.chatId) {
          setCurrent(chat.id);
          navigateToChat(chat.id, true);
        }
        signal.throwIfAborted();
      }
      let userMessageId = retry ? conversation?.messages.slice().reverse().find((message) => message.role === "user")?.id : undefined;
      if (!retry || !current) {
        const optimisticAttachments = fileList.map((file) => ({
          id: "",
          filename: file.name,
          mimeType: resolveAttachmentMimeType(file),
          sizeBytes: file.size,
          localFile: file,
        }));
        const userMsg = {
          id: crypto.randomUUID(),
          role: "user" as const,
          content: [{ kind: "text" as const, text: contract?.displayText ?? trimmed }],
          timestamp: new Date().toISOString(),
          ...(optimisticAttachments.length > 0 ? { attachments: optimisticAttachments } : {}),
        };
        userMessageId = userMsg.id;
        setConversations((list) =>
          list.map((c) =>
            c.id === chatId
              ? {
                  ...c,
                  title:
                    c.title === "New conversation" && !renamed.current.has(c.id) ? (contract?.displayText ?? trimmed).slice(0, 32) : c.title,
                  messages: [...c.messages, userMsg],
                  messageCount: undefined,
                }
              : c,
          ),
        );
      }

      let uploadIds: string[] = [];
      if (fileList.length > 0 && backend.upload) {
        setProgress(fileList.length > 1 ? "Uploading attachments" : "Uploading attachment");
        run.uploading = true;
        try {
          uploadIds = await uploadChatFiles(backend, chatId, fileList, signal);
        } finally {
          run.uploading = false;
        }
      }
      if (!alive.current) return;
      let acceptedTurnId: string | undefined;
      const messages = await backend.send(chatId, trimmed, {
        signal, executionMode,
        ...(contract ? { contractMode: contract.mode, ...(contract.mode && contract.action ? { contractAction: contract.action } : {}), ...(contract.code !== undefined ? { code: contract.code } : {}) } : {}),
        ...(uploadIds.length > 0 ? { uploadIds } : {}),
        onProgress: setProgress,
        onTitled: (title) => setConversations((list) => list.map((c) => (c.id === chatId ? { ...c, title } : c))),
        onAccepted: (turnId, traceAvailable) => {
          acceptedTurnId = turnId;
          updatePending({ turnId, traceAvailable });
        },
        onSeedReview: (count) => new Promise<boolean>((resolve) => {
          if (!alive.current || signal.aborted) { resolve(false); return; }
          const respond = (approved: boolean) => {
            signal.removeEventListener('abort', abort);
            run.respond = undefined;
            if (alive.current) updateChat(chatId, { seedReview: undefined });
            resolve(approved);
          };
          const abort = () => respond(false);
          signal.addEventListener('abort', abort, { once: true });
          run.respond = respond;
          updateChat(chatId, { seedReview: { chatId, count, respond } });
          setProgress('Waiting for your confirmation');
        }),
      });
      if (!alive.current) return;
      const assistantMessages = messages.filter((m) => m.role !== "user");
      const savedUser = messages.find((m) => m.role === 'user');
      updateChat(chatId, {
        error: "",
        autopayEnabled: executionMode === 'autopay' && assistantMessages.some((message) => message.content.some((part) => part.kind === "clarification")),
      });
      setConversations((list) =>
        list.map((c) =>
          c.id === chatId
            ? {
                ...c,
                messages: [...c.messages.map((message) => message.id === userMessageId && savedUser?.content[0]?.kind === 'text'
                  && savedUser.content[0].text !== trimmed
                  ? { ...savedUser, id: message.id } : message), ...assistantMessages],
                messageCount: undefined,
              }
            : c,
        ),
      );
      if (uploadIds.length > 0 && acceptedTurnId && backend.history) {
        void backend.history(chatId).then((history) => {
          const saved = history.find((message) => message.role === "user" && message.turnId === acceptedTurnId);
          if (!alive.current || !saved) return;
          setConversations((list) => list.map((c) => c.id === chatId ? {
            ...c, messages: c.messages.map((message) => message.id === userMessageId ? { ...saved, id: message.id } : message),
          } : c));
        }).catch(() => undefined);
      }
      return true;
    } catch (e) {
      if (!alive.current) return;
      updateChat(chatId, { autopayEnabled: false });
      if ((e as Error).name !== "AbortError") {
        const deliveryUnknown = e instanceof ChatRequestError && e.code === "DELIVERY_UNKNOWN";
        updateChat(chatId, {
          error: (e as Error).message,
          failed: deliveryUnknown ? undefined : { text, chatId, executionMode, ...(fileList.length > 0 ? { files: fileList } : {}), ...(contract ? { contract } : {}) },
        });
      }
    } finally {
      run.respond?.(false);
      active.current.delete(chatId);
      if (alive.current) updateChat(chatId, { pending: undefined });
    }
  }
  async function renameChat(chatId: string, title: string) {
    await backend.rename(chatId, title);
    renamed.current.add(chatId);
    setConversations((list) => list.map((c) => c.id === chatId ? { ...c, title } : c));
  }
  function refresh() {
    if (busy) return;
    if (current && backend.history) {
      setLoaded((ids) => {
        const next = new Set(ids);
        next.delete(current);
        return next;
      });
    } else {
      void load();
    }
  }

  return {
    autopayEnabled, setAutopayEnabled: (value: boolean) => updateChat(current, { autopayEnabled: value }), supportsAutopay: !!backend.supportsAutopay,
    conversations, conversation, current, setCurrent, loading, busy, canSend, supportsUpload: !!backend.upload,
    backend, pending, seedReview, error: error || listError,
    setError: (value: string) => updateChat(current, { error: value }),
    failed, load, refresh, newChat, send, deleteChat, deleting, renameChat,
    creatingChat: states[""]?.pending !== undefined,
    runningChatIds,
  };
}
