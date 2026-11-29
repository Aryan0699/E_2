import { useEffect, useRef, useState } from "react";
import { useApp } from "../../app/AppContext";
import { navigateToChat, parseCurrentRoute } from "../../app/router";
import type { Conversation } from "../../types";
import { ChatRequestError } from "../realtime/socket";
import type { ChatBackend } from "./backend";

export function useChatSession(backend: ChatBackend, visible: boolean) {
  const { route } = useApp();
  const [conversations, setConversations] = useState<Conversation[]>([]),
    [current, setCurrent] = useState<string>(() => {
      const route = parseCurrentRoute();
      return route.view === "chat" && route.chatId ? route.chatId : "";
    }),
    [loading, setLoading] = useState(true),
    [creating, setCreating] = useState(false),
    [error, setError] = useState(""),
    [failed, setFailed] = useState<{ text: string; chatId: string; file?: File }>(),
    [pending, setPending] = useState<{ chatId: string; controller: AbortController; progress: string;
      turnId?: string; traceAvailable?: boolean }>();
  const [seedReview, setSeedReview] = useState<{ chatId: string; count: number; respond: (approved: boolean) => void }>();
  const seedReviewRef = useRef<{ respond: (approved: boolean) => void } | null>(null);
  // Chats whose messages are on screen (live: loaded when first opened; mock: always).
  const [loaded, setLoaded] = useState<ReadonlySet<string>>(new Set());
  const active = useRef<AbortController | null>(null);
  const upload = useRef<AbortController | null>(null);
  const alive = useRef(false);
  const busy = creating || pending !== undefined;
  const conversation = conversations.find((c) => c.id === current);
  const canSend = !!conversation && (!backend.history || loaded.has(current));
  const routeChatId = route.view === "chat" ? route.chatId : undefined;

  async function load(attempt = 1) {
    setLoading(true);
    setError("");
    try {
      let list = await backend.list();
      if (!alive.current) return;
      if (!list.length) list = [await backend.create()];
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
        list[0].id;
      setCurrent(targetId);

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
  async function newChat() {
    if (busy || active.current) return;
    setCreating(true);
    setError("");
    try {
      const c = await backend.create();
      setLoaded((set) => new Set(set).add(c.id)); // a new chat is empty: nothing to fetch
      setConversations((list) => [c, ...list]);
      setCurrent(c.id);
      if (alive.current && parseCurrentRoute().view === "chat") navigateToChat(c.id, false);
      setFailed(undefined);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setCreating(false);
    }
  }
  async function send(text: string, retry: boolean, file?: File | null) {
    const trimmed = text.trim() || (file ? "Summarize this attachment." : "");
    if (!trimmed || active.current || !canSend) return;
    const controller = new AbortController();
    active.current = controller;
    setPending({ chatId: current, controller, progress: "" });
    setError("");
    setFailed(undefined);
    const setProgress = (progress: string) => setPending((value) =>
      value?.controller === controller ? { ...value, progress } : value,
    );

    if (!retry) {
      const userMsg = {
        id: crypto.randomUUID(),
        role: "user" as const,
        content: [{ kind: "text" as const, text: trimmed }],
        timestamp: new Date().toISOString(),
      };
      setConversations((list) =>
        list.map((c) =>
          c.id === current
            ? {
                ...c,
                title:
                  c.title === "New conversation" ? trimmed.slice(0, 32) : c.title,
                messages: [...c.messages, userMsg],
                messageCount: undefined,
              }
            : c,
        ),
      );
    }

    try {
      const { signal } = controller;
      let uploadId: string | undefined;
      if (file && backend.upload) {
        setProgress("Uploading attachment");
        upload.current = controller;
        try {
          uploadId = await backend.upload(current, file, signal);
        } finally {
          upload.current = null;
        }
        signal.throwIfAborted();
      }
      if (!alive.current) return;
      const messages = await backend.send(current, trimmed, {
        signal,
        ...(uploadId ? { uploadId } : {}),
        onProgress: setProgress,
        onAccepted: (turnId, traceAvailable) => setPending((value) =>
          value?.controller === controller ? { ...value, turnId, traceAvailable } : value),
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
          setSeedReview({ chatId: current, count, respond });
          setProgress('Waiting for your confirmation');
        }),
      });
      const assistantMessages = messages.filter((m) => m.role !== "user");
      setConversations((list) =>
        list.map((c) =>
          c.id === current
            ? {
                ...c,
                title:
                  c.title === "New conversation" ? trimmed.slice(0, 32) : c.title,
                messages: [...c.messages, ...assistantMessages],
                messageCount: undefined,
              }
            : c,
        ),
      );
      setError("");
      return true;
    } catch (e) {
      if ((e as Error).name !== "AbortError") {
        setError((e as Error).message);
        if (!(e instanceof ChatRequestError) || e.code !== "DELIVERY_UNKNOWN") {
          setFailed({ text, chatId: current, ...(file ? { file } : {}) });
        }
      }
    } finally {
      seedReviewRef.current?.respond(false);
      active.current = null;
      setPending(undefined);
    }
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
    conversations, conversation, current, setCurrent, loading, busy, canSend, supportsUpload: !!backend.upload,
    backend, pending, seedReview, error, setError, failed, setFailed, load, refresh, newChat, send,
  };
}
