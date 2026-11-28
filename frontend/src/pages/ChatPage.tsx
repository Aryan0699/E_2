import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowDown,
  History,
  LoaderCircle,
  Paperclip,
  Plus,
  Send,
  Square,
  User,
  MessageSquare,
  SquarePen,
  ChevronDown,
  Settings2,
} from "lucide-react";
import type { Conversation } from "../types";
import { useApp } from "../app/AppContext";
import { parseCurrentRoute, navigateToChat } from "../app/router";
import { EthMark, ErrorState, Loading, Modal } from "../components/common/UI";
import { StructuredMessage } from "../components/chat/StructuredMessage";
import type { ChatBackend, TraceEvent } from "../features/chat/backend";
import { LiveChat } from "../features/chat/LiveChat";

/** The chat talks to the API host: wallet sign-in, then the WebSocket. */
export function ChatPage() {
  return <LiveChat />;
}

/** The chat UI. `account` is shown in the header (who is signed in, sign out). */
export function ChatView({ backend, account }: { backend: ChatBackend; account?: ReactNode }) {
  const { recipient, setRecipient } = useApp();
  const [conversations, setConversations] = useState<Conversation[]>([]),
    [current, setCurrent] = useState<string>(() => {
      const route = parseCurrentRoute();
      return route.view === "chat" && route.chatId ? route.chatId : "";
    }),
    [input, setInput] = useState(""),
    [loading, setLoading] = useState(true),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [failed, setFailed] = useState<{ text: string; chatId: string; file?: File }>(),
    [history, setHistory] = useState(false),
    [progress, setProgress] = useState(""),
    [settingsOpen, setSettingsOpen] = useState(false),
    [advancedMode, setAdvancedMode] = useState(false),
    [settingsError, setSettingsError] = useState(""),
    [activeTurnId, setActiveTurnId] = useState<string>(),
    [activeTraceAvailable, setActiveTraceAvailable] = useState(false),
    [openTraceId, setOpenTraceId] = useState<string>(),
    [traceEvents, setTraceEvents] = useState<Record<string, TraceEvent[]>>({}),
    [traceError, setTraceError] = useState<Record<string, string>>({});
  // Chats whose messages are on screen (live: loaded when first opened; mock: always).
  const [loaded, setLoaded] = useState<ReadonlySet<string>>(new Set());
  const end = useRef<HTMLDivElement>(null);
  const initialScroll = useRef(true);
  const controller = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  const [attachment, setAttachment] = useState<{ chatId: string; file: File }>();
  const selectedFile = attachment?.chatId === current ? attachment.file : undefined;
  const attachmentInput = useRef<HTMLInputElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const conversation = conversations.find((c) => c.id === current);
  const requestKey = useRef(crypto.randomUUID());
  async function load(attempt = 1) {
    setLoading(true);
    setError("");
    try {
      let list = await backend.list();
      if (backend.advancedMode) {
        try { setAdvancedMode(await backend.advancedMode()); }
        catch (error) { setSettingsError((error as Error).message); }
      }
      if (!list.length) list = [await backend.create()];
      // Keep messages already fetched: a list reply carries none, and must not wipe history on screen.
      setConversations((prev) =>
        list.map((c) => {
          const existing = prev.find((p) => p.id === c.id);
          return existing && existing.messages.length ? { ...c, messages: existing.messages } : c;
        }),
      );
      const route = parseCurrentRoute();
      const routeChatId = route.view === "chat" ? route.chatId : undefined;
      const targetId =
        (routeChatId && list.some((c) => c.id === routeChatId) ? routeChatId : undefined) ??
        (current && list.some((c) => c.id === current) ? current : undefined) ??
        list[0].id;
      setCurrent(targetId);
      navigateToChat(targetId, true);
      setError("");
      setLoading(false);
    } catch (e) {
      const msg = (e as Error).message;
      if (
        attempt < 4 &&
        (msg.includes("connection") ||
          msg.includes("Not connected") ||
          msg.includes("DISCONNECTED") ||
          msg.includes("WebSocket"))
      ) {
        await new Promise((resolve) => setTimeout(resolve, 600));
        return load(attempt + 1);
      }
      setError(msg);
      setLoading(false);
    }
  }
  useEffect(() => {
    void load();
    return () => controller.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- load once per backend (the page is keyed by session)
  }, [backend]);
  // Synchronize current chat with browser history navigation (Back/Forward)
  useEffect(() => {
    const onPop = () => {
      const route = parseCurrentRoute();
      if (route.view === "chat" && route.chatId && route.chatId !== current) {
        setCurrent(route.chatId);
        setError("");
        setFailed(undefined);
      }
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [current]);
  // Live: fetch a chat's messages the first time it is opened.
  useEffect(() => {
    // Wait until load() has put the chat in the list, or the fetched messages have nowhere to go.
    if (!backend.history || !current || loaded.has(current) || !conversations.some((c) => c.id === current)) return;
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
  }, [backend, current, loaded, conversations]);
  useEffect(() => { setOpenTraceId(undefined); }, [current, advancedMode]);
  useEffect(() => {
    if (!openTraceId || !current || !backend.watchTrace) return;
    setTraceError((previous) => ({ ...previous, [openTraceId]: '' }));
    let cancelled = false;
    let stop: (() => void) | undefined;
    void backend.watchTrace(current, openTraceId, (event) => {
      if (cancelled) return;
      setTraceEvents((previous) => {
        const currentEvents = previous[openTraceId] ?? [];
        if (currentEvents.some((item) => item.id === event.id)) return previous;
        return { ...previous, [openTraceId]: [...currentEvents, event].sort((a, b) => a.id - b.id) };
      });
    }).then((unsubscribe) => {
      if (cancelled) unsubscribe();
      else stop = unsubscribe;
    }).catch((error: unknown) => {
      if (!cancelled) setTraceError((previous) => ({ ...previous, [openTraceId]: (error as Error).message }));
    });
    return () => { cancelled = true; stop?.(); };
  }, [backend, current, openTraceId]);
  useEffect(() => {
    if (conversation && initialScroll.current) initialScroll.current = false;
    else end.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [conversation]);
  useEffect(() => {
    if (recipient) {
      setInput(`Send 0.1 ETH to ${recipient}`);
      setRecipient("");
      composer.current?.focus();
    }
  }, [recipient, setRecipient]);
  async function newChat() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const c = await backend.create();
      setLoaded((set) => new Set(set).add(c.id)); // a new chat is empty: nothing to fetch
      setConversations((list) => [c, ...list]);
      setCurrent(c.id);
      navigateToChat(c.id, false);
      setInput("");
      setFailed(undefined);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function send(text = input, retry = false, file: File | null | undefined = selectedFile) {
    const trimmed = text.trim() || (file ? "Summarize this attachment." : "");
    if (!trimmed || inFlight.current || !current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setFailed(undefined);
    if (!retry) requestKey.current = crypto.randomUUID();
    setInput("");
    setProgress("");
    controller.current = new AbortController();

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
      const { signal } = controller.current;
      let uploadId: string | undefined;
      if (file && backend.upload) {
        setProgress("Uploading attachment");
        uploadId = await backend.upload(current, file, signal);
        signal.throwIfAborted();
      }
      const messages = await backend.send(current, trimmed, {
        signal,
        ...(uploadId ? { uploadId } : {}),
        idempotencyKey: requestKey.current,
        onProgress: setProgress,
        onAccepted: (turnId, enabled) => { setActiveTurnId(turnId); setActiveTraceAvailable(enabled); },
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
      if (file) setAttachment((value) => value?.file === file ? undefined : value);
      setError("");
    } catch (e) {
      if ((e as Error).name !== "AbortError") {
        setError((e as Error).message);
        setFailed({ text, chatId: current, ...(file ? { file } : {}) });
      }
    } finally {
      setBusy(false);
      setProgress("");
      setActiveTurnId(undefined);
      setActiveTraceAvailable(false);
      inFlight.current = false;
    }
  }
  return (
    <div className="chat-page">
      <header className="chat-header">
        <div>
          <h1>Wallet assistant</h1>
        </div>
        <div className="header-actions">
          {account}
          {backend.setAdvancedMode && (
            <button className="icon-button" aria-label="Chat settings" title="Chat settings" onClick={() => setSettingsOpen(true)}>
              <Settings2 size={20} />
            </button>
          )}
          <button
            className="icon-button"
            aria-label="Chat history"
            title="Chat history"
            onClick={() => setHistory(true)}
          >
            <History size={20} />
          </button>
          <button className="new-chat" disabled={busy} onClick={newChat}>
            <SquarePen size={17} />
            <span>New chat</span>
          </button>
        </div>
      </header>
      <div className="chat-scroll">
        {loading ? (
          <Loading />
        ) : !conversation ? (
          <ErrorState
            error={error || "Unable to load conversation"}
            retry={() => void load()}
          />
        ) : !loaded.has(current) && conversation.messages.length === 0 ? (
          <Loading />
        ) : (
          <div className="messages">
            {conversation.messages.length === 0 ? (
              <div className="empty-chat-state">
                <div className="empty-chat-icon">
                  <EthMark />
                </div>
                <h2>How can I help you today?</h2>
                <p className="muted">
                  Ask questions about your wallet, check balances, or compose on-chain transactions.
                </p>
              </div>
            ) : (
              conversation.messages.map((message) => (
                <div key={message.id} className={`message-row ${message.role}`}>
                  <div
                    className={`avatar ${message.role === "assistant" ? "agent-avatar" : ""}`}
                  >
                    {message.role === "assistant" ? (
                      <EthMark />
                    ) : (
                      <User size={22} />
                    )}
                  </div>
                  <div className="message-content">
                    {message.content.map((part, i) => (
                      <StructuredMessage
                        key={`${message.id}-${i}`}
                        content={part}
                        onReply={(s) => void send(s)}
                      />
                    ))}
                    {advancedMode && message.role === 'assistant' && message.turnId && message.traceAvailable && (
                      <TraceToggle turnId={message.turnId} openTraceId={openTraceId} setOpenTraceId={setOpenTraceId} events={traceEvents[message.turnId] ?? []} error={traceError[message.turnId]} />
                    )}
                  </div>
                </div>
              ))
            )}
            {busy && (
              <div className="message-row assistant">
                <div className="avatar agent-avatar">
                  <EthMark />
                </div>
                <div className="message-content">
                  <div className="message-bubble thinking">
                    <span /><span /><span />
                    {progress || "Preparing your response"}
                  </div>
                  {advancedMode && activeTraceAvailable && activeTurnId && (
                    <TraceToggle turnId={activeTurnId} openTraceId={openTraceId} setOpenTraceId={setOpenTraceId} events={traceEvents[activeTurnId] ?? []} error={traceError[activeTurnId]} />
                  )}
                </div>
              </div>
            )}
            {error && (
              <ErrorState
                error={error}
                retry={() => {
                  setError("");
                  if (failed?.chatId === current) void send(failed.text, true, failed.file ?? null);
                  else void load();
                }}
              />
            )}
            <div ref={end} />
          </div>
        )}
      </div>
      {settingsOpen && (
        <Modal title="Chat settings" onClose={() => setSettingsOpen(false)}>
          <label className="advanced-mode-setting">
            <span><strong>Advanced mode</strong><small>Show live pipeline activity under each assistant reply.</small></span>
            <input type="checkbox" checked={advancedMode} onChange={async (event) => {
              const enabled = event.currentTarget.checked;
              setSettingsError("");
              try { setAdvancedMode(await backend.setAdvancedMode!(enabled)); }
              catch (error) { setSettingsError((error as Error).message); }
            }} />
          </label>
          {settingsError && <p className="notice warn">{settingsError}</p>}
        </Modal>
      )}
      <div className="composer-wrap">
        {selectedFile && (
          <div className="row">
            <span>{selectedFile.name}</span>
            <button type="button" disabled={busy} onClick={() => setAttachment(undefined)}>Remove attachment</button>
          </div>
        )}
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <button
            className="composer-plus"
            type="button"
            title="Quick prompts"
            aria-label="Quick prompts"
            onClick={() => setInput(input ? "" : "Show my balance")}
          >
            <Plus size={22} />
          </button>
          {backend.upload && (
            <>
              <input
                ref={attachmentInput}
                hidden
                type="file"
                accept=".png,.jpg,.jpeg,.pdf,image/png,image/jpeg,application/pdf"
                onChange={(event) => {
                  const file = event.currentTarget.files?.[0];
                  event.currentTarget.value = "";
                  if (!file) return;
                  if (file.size > 10 * 1024 * 1024) {
                    setError("Attachments are limited to 10 MB");
                    return;
                  }
                  setError("");
                  setAttachment({ chatId: current, file });
                }}
              />
              <button className="composer-plus" type="button" aria-label="Attach image or PDF"
                title="Attach image or PDF" disabled={loading || busy || !current}
                onClick={() => attachmentInput.current?.click()}>
                <Paperclip size={20} />
              </button>
            </>
          )}
          <textarea
            ref={composer}
            rows={1}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault();
                void send();
              }
            }}
            placeholder="Ask your wallet assistant…"
            aria-label="Message your wallet assistant"
            disabled={loading}
          />
          {busy && inFlight.current ? (
            <button
              className="send-button"
              type="button"
              aria-label="Stop the reply"
              title="Stop the reply"
              onClick={() => controller.current?.abort()}
            >
              <Square size={18} />
            </button>
          ) : (
            <button
              className="send-button"
              disabled={busy || (!input.trim() && !selectedFile) || loading}
              aria-label="Send message"
              type="submit"
            >
              {busy ? (
                <LoaderCircle size={21} className="spin" />
              ) : (
                <Send size={22} />
              )}
            </button>
          )}
        </form>
        <div className="composer-caption">
          <span>
            <span className="tiny-dot" /> You approve every transaction
          </span>
          <button
            className="text-button"
            onClick={() => end.current?.scrollIntoView({ behavior: "smooth" })}
          >
            <ArrowDown size={12} />
            Latest message
          </button>
        </div>
      </div>
      {history && (
        <Modal title="Your conversations" onClose={() => setHistory(false)}>
          <div className="history-list">
            {conversations.map((c) => (
              <button
                key={c.id}
                className={current === c.id ? "active" : ""}
                onClick={() => {
                  setCurrent(c.id);
                  navigateToChat(c.id, false);
                  setHistory(false);
                  setError("");
                  setFailed(undefined);
                }}
              >
                <MessageSquare size={18} />
                <span>{c.title}</span>
                <small>{c.messageCount ?? c.messages.length} messages</small>
              </button>
            ))}
          </div>
          <button
            className="primary"
            disabled={busy}
            onClick={() => {
              setHistory(false);
              void newChat();
            }}
          >
            <Plus size={17} />
            New conversation
          </button>
        </Modal>
      )}
    </div>
  );
}

function TraceToggle({ turnId, openTraceId, setOpenTraceId, events, error }: {
  turnId: string;
  openTraceId?: string;
  setOpenTraceId: (turnId: string | undefined) => void;
  events: TraceEvent[];
  error?: string;
}) {
  const open = openTraceId === turnId;
  return (
    <div className="chat-trace">
      <button type="button" className="chat-trace-toggle" aria-expanded={open} onClick={() => setOpenTraceId(open ? undefined : turnId)}>
        <ChevronDown size={14} className={open ? 'open' : ''} />
        {open ? 'Hide activity' : 'View activity'}
      </button>
      {open && <div className="chat-trace-events" aria-live="polite">
        {events.length === 0 && !error && <p className="muted">Loading activity…</p>}
        {error && <p className="notice warn">Could not load activity: {error}</p>}
        {events.map((event) => (
          <div className={`chat-trace-event ${event.status}`} key={event.id}>
            <div className="chat-trace-heading"><span>{event.label}</span><small>{event.status === 'running' ? 'In progress' : event.status}</small></div>
            {event.input && <div className="chat-trace-detail"><strong>Input</strong><pre>{event.input}</pre></div>}
            {event.output && <div className="chat-trace-detail"><strong>Output</strong><pre>{event.output}</pre></div>}
          </div>
        ))}
      </div>}
    </div>
  );
}
