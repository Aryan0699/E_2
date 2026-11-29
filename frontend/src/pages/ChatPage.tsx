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
import { useApp } from "../app/AppContext";
import { navigateToChat } from "../app/router";
import { EthMark, ErrorState, Loading, Modal } from "../components/common/UI";
import { StructuredMessage } from "../components/chat/StructuredMessage";
import type { useChatSession } from "../features/chat/useChatSession";
import type { TraceEvent } from "../features/chat/backend";

/** The routed chat UI. The authenticated session owns conversation and send state. */
export function ChatView({ chat, account }: { chat: ReturnType<typeof useChatSession>; account?: ReactNode }) {
  const { recipient, setRecipient } = useApp();
  const {
    backend, conversations, conversation, current, setCurrent, loading, busy, canSend, supportsUpload, pending, seedReview,
    error, setError, failed, setFailed, load, refresh,
  } = chat;
  const [input, setInput] = useState("");
  const [history, setHistory] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [advancedMode, setAdvancedMode] = useState(false);
  const [settingsError, setSettingsError] = useState('');
  const [openTraceId, setOpenTraceId] = useState<string>();
  const [traceEvents, setTraceEvents] = useState<Record<string, TraceEvent[]>>({});
  const [traceError, setTraceError] = useState<Record<string, string>>({});
  const activeTurnId = pending?.turnId;
  const activeTraceAvailable = pending?.traceAvailable;
  useEffect(() => {
    if (!backend.advancedMode) return;
    void backend.advancedMode().then(setAdvancedMode).catch((error: unknown) => setSettingsError(String(error)));
  }, [backend]);
  useEffect(() => {
    if (!openTraceId || !current || !backend.watchTrace) return;
    let stopped = false;
    let unsubscribe: (() => void) | undefined;
    void backend.watchTrace(current, openTraceId, (event) => {
      if (stopped) return;
      setTraceEvents((previous) => {
        const events = previous[openTraceId] ?? [];
        return events.some((item) => item.id === event.id) ? previous :
          { ...previous, [openTraceId]: [...events, event].sort((a, b) => a.id - b.id) };
      });
    }).then((stop) => { if (stopped) stop(); else unsubscribe = stop; })
      .catch((error: unknown) => setTraceError((previous) => ({ ...previous, [openTraceId]: String(error) })));
    return () => { stopped = true; unsubscribe?.(); };
  }, [backend, current, openTraceId]);
  const [attachment, setAttachment] = useState<{ chatId: string; file: File }>();
  const selectedFile = attachment?.chatId === current ? attachment.file : undefined;
  const end = useRef<HTMLDivElement>(null);
  const initialScroll = useRef(true);
  const attachmentInput = useRef<HTMLInputElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const progress = pending?.chatId === current ? pending.progress : "";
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
    await chat.newChat();
    setInput("");
  }

  async function send(text = input, retry = false, file: File | null | undefined = selectedFile) {
    if (!canSend || busy || (!text.trim() && !file)) return;
    setInput("");
    if (await chat.send(text, retry, file)) {
      if (file) setAttachment((value) => value?.file === file ? undefined : value);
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
        ) : !canSend && conversation.messages.length === 0 ? (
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
            {pending?.chatId === current && (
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
            {seedReview?.chatId === current && (
              <div className="message-row assistant">
                <div className="avatar agent-avatar"><EthMark /></div>
                <div className="message-content">
                  <div className="seed-review-box" role="alertdialog" aria-label="Seed word confirmation">
                    <strong>Possible recovery words detected</strong>
                    <p>{seedReview.count} possible seed words were detected. Continuing may send these words to the assistant. Other safety checks still apply. Do you want to continue?</p>
                    <div className="seed-review-actions">
                      <button type="button" onClick={() => seedReview.respond(false)}>No, stop</button>
                      <button type="button" className="primary" onClick={() => seedReview.respond(true)}>Yes, continue</button>
                    </div>
                  </div>
                </div>
              </div>
            )}
            {error && (
              <ErrorState
                error={error}
                retry={() => {
                  setError("");
                  if (failed?.chatId === current) void send(failed.text, true, failed.file ?? null);
                  else refresh();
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
          {supportsUpload && (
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
          {pending ? (
            <button
              className="send-button"
              type="button"
              aria-label="Stop the reply"
              title="Stop the reply"
              onClick={() => pending.controller.abort()}
            >
              <Square size={18} />
            </button>
          ) : (
            <button
              className="send-button"
              disabled={busy || (!input.trim() && !selectedFile) || loading || !canSend}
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
