import { useEffect, useRef, useState } from "react";
import { useApp } from "../../app/AppContext";
import { navigateToChat, parseCurrentRoute } from "../../app/router";
import type { Conversation } from "../../types";
import { ChatRequestError } from "../realtime/socket";
import type { ChatBackend } from "./backend";
import { ApiError } from "../../services/apiClient";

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

export function useChatSession(backend: ChatBackend, visible: boolean) {
  const { route } = useApp();
  const [conversations, setConversations] = useState<Conversation[]>([]),
    [current, setCurrent] = useState<string>(() => {
      const route = parseCurrentRoute();
      return route.view === "chat" && route.chatId ? route.chatId : "";
    }),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(""),
    [failed, setFailed] = useState<{ text: string; chatId: string; files?: File[]; executionMode?: 'wallet' | 'autopay' }>(),
    [pending, setPending] = useState<{ chatId: string; controller: AbortController; progress: string; turnId?: string; traceAvailable?: boolean }>();
  const [autopayEnabled, setAutopayEnabled] = useState(false);
  useEffect(() => { setAutopayEnabled(false); }, [current]);
  const [seedReview, setSeedReview] = useState<{ chatId: string; count: number; respond: (approved: boolean) => void }>();
  const seedReviewRef = useRef<{ respond: (approved: boolean) => void } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const deleteInFlight = useRef(false);
  const renamed = useRef(new Set<string>());
  // Chats whose messages are on screen (live: loaded when first opened; mock: always).
  const [loaded, setLoaded] = useState<ReadonlySet<string>>(new Set());
  const active = useRef<AbortController | null>(null);
  const upload = useRef<AbortController | null>(null);
  const alive = useRef(false);
  const busy = deleting || pending !== undefined;
  const conversation = current ? conversations.find((c) => c.id === current) : draft;
  const canSend = !loading && !!conversation && (!current || !backend.history || loaded.has(current));
  const routeChatId = route.view === "chat" ? route.chatId : undefined;

  async function load(attempt = 1) {
    setLoading(true);
    setError("");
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
      if (!targetId && route.view === "chat" && route.chatId) navigateToChat(undefined, true);

      setError("");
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
      setError(msg);
      setLoading(false);
    }
  }
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      seedReviewRef.current?.respond(false);
      upload.current?.abort();
    };
  }, []);
  const started = useRef(false);
  useEffect(() => {
    if (!visible || started.current) return;
    started.current = true;
    void load();
    // The session component is keyed by token.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible]);
  useEffect(() => {
    if (!visible || loading) return;
    if (routeChatId && conversations.some((c) => c.id === routeChatId)) {
      setCurrent(routeChatId);
    } else if (current && parseCurrentRoute().view === "chat") {
      navigateToChat(current, true);
    }
  }, [visible, loading, routeChatId, current, conversations]);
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
          setError("");
          return;
        } catch (e) {
          if (cancelled) return;
          if (attempts < 3) {
            await new Promise((r) => setTimeout(r, 600));
          } else {
            console.warn("Could not load chat history:", e);
            setLoaded((set) => new Set(set).add(current));
            setError("Unable to load chat history. Please try again.");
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
          if (active.current) break;
          const messages = await backend.history!(current);
          if (!stopped && !active.current) setConversations((list) => list.map((c) => c.id === current ? { ...c, messages } : c));
        }
      } catch { /* reconnect snapshots and manual refresh recover history */ }
      finally { fetching = false; }
    };
    void backend.watchWorkflow(current, (mode, status) => {
      if (status === 'awaiting_user') setAutopayEnabled(mode === 'autopay');
      void refreshWorkflow();
    }).then((unsubscribe) => {
      if (stopped) unsubscribe(); else stop = unsubscribe;
    }).catch(() => undefined);
    return () => { stopped = true; stop?.(); };
  }, [backend, current]);

  function openDraft(replace: boolean) {
    setCurrent("");
    setError("");
    setFailed(undefined);
    if (parseCurrentRoute().view === "chat") navigateToChat(undefined, replace);
  }
  function newChat() {
    if (busy || active.current || deleteInFlight.current) return;
    openDraft(false);
  }
  async function deleteChat(chatId: string) {
    if (busy || loading || active.current || deleteInFlight.current) return false;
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
      setFailed((value) => value?.chatId === chatId ? undefined : value);
      setError("");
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
  async function send(text: string, retry: boolean, files?: File[] | File | null) {
    const fileList = Array.isArray(files) ? files : files ? [files] : [];
    const trimmed = text.trim() || (fileList.length > 0 ? "Summarize this attachment." : "");
    if (!trimmed || active.current || deleteInFlight.current || !canSend) return;
    const controller = new AbortController();
    active.current = controller;
    const executionMode = retry && failed?.chatId === current ? failed.executionMode ?? 'wallet' : autopayEnabled ? 'autopay' : 'wallet';
    setPending({ chatId: current, controller, progress: "" });
    setError("");
    setFailed(undefined);
    const setProgress = (progress: string) => setPending((value) =>
      value?.controller === controller ? { ...value, progress } : value,
    );

    let chatId = current;
    try {
      const { signal } = controller;
      if (!chatId) {
        // Attachments are scoped to a chat, so allocate the ID before uploading.
        const chat = await backend.create();
        if (!alive.current) return;
        chatId = chat.id;
        setLoaded((ids) => new Set(ids).add(chat.id));
        setConversations((list) => [chat, ...list]);
        setCurrent(chat.id);
        if (parseCurrentRoute().view === "chat") navigateToChat(chat.id, true);
        setPending({ chatId, controller, progress: "" });
        signal.throwIfAborted();
      }
      if (!retry || !current) {
        const userMsg = {
          id: crypto.randomUUID(),
          role: "user" as const,
          content: [{ kind: "text" as const, text: trimmed }],
          timestamp: new Date().toISOString(),
        };
        setConversations((list) =>
          list.map((c) =>
            c.id === chatId
              ? {
                  ...c,
                  title:
                    c.title === "New conversation" && !renamed.current.has(c.id) ? trimmed.slice(0, 32) : c.title,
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
        upload.current = controller;
        try {
          uploadIds = await uploadChatFiles(backend, chatId, fileList, signal);
        } finally {
          upload.current = null;
        }
      }
      if (!alive.current) return;
      const messages = await backend.send(chatId, trimmed, {
        signal, executionMode,
        ...(uploadIds.length > 0 ? { uploadIds } : {}),
        onProgress: setProgress,
        onTitled: (title) => setConversations((list) => list.map((c) => (c.id === chatId ? { ...c, title } : c))),
        onAccepted: (turnId, traceAvailable) => setPending((value) =>
          value?.controller === controller ? { ...value, turnId, traceAvailable } : value,
        ),
        onSeedReview: (count) => new Promise<boolean>((resolve) => {
          if (signal.aborted) { resolve(false); return; }
          const respond = (approved: boolean) => {
            signal.removeEventListener('abort', abort);
            seedReviewRef.current = null;
            setSeedReview(undefined);
            resolve(approved);
          };
          const abort = () => respond(false);
          signal.addEventListener('abort', abort, { once: true });
          seedReviewRef.current = { respond };
          setSeedReview({ chatId, count, respond });
          setProgress('Waiting for your confirmation');
        }),
      });
      const assistantMessages = messages.filter((m) => m.role !== "user");
      setAutopayEnabled(executionMode === 'autopay' && assistantMessages.some((message) => message.content.some((part) => part.kind === "clarification")));
      setConversations((list) =>
        list.map((c) =>
          c.id === chatId
            ? {
                ...c,
                messages: [...c.messages, ...assistantMessages],
                messageCount: undefined,
              }
            : c,
        ),
      );
      setError("");
      return true;
    } catch (e) {
      setAutopayEnabled(false);
      if ((e as Error).name !== "AbortError") {
        setError((e as Error).message);
        if (!(e instanceof ChatRequestError) || e.code !== "DELIVERY_UNKNOWN") {
          setFailed({ text, chatId, executionMode, ...(fileList.length > 0 ? { files: fileList } : {}) });
        }
      }
    } finally {
      seedReviewRef.current?.respond(false);
      active.current = null;
      setPending(undefined);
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
    autopayEnabled, setAutopayEnabled, supportsAutopay: !!backend.supportsAutopay,
    conversations, conversation, current, setCurrent, loading, busy, canSend, supportsUpload: !!backend.upload,
    backend, pending, seedReview, error, setError, failed, setFailed, load, refresh, newChat, send, deleteChat, deleting, renameChat,
  };
}
