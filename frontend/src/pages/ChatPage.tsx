import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowDown,
  ArrowUp,
  History,
  LoaderCircle,
  Paperclip,
  Plus,
  Square,
  User,
  MessageSquare,
  SquarePen,
  ChevronDown,
  Settings2,
  Ellipsis,
  Trash2,
} from "lucide-react";
import { useApp } from "../app/AppContext";
import { navigateToChat } from "../app/router";
import { EthMark, ErrorState, Loading, Modal } from "../components/common/UI";
import { StructuredMessage } from "../components/chat/StructuredMessage";
import type { useChatSession } from "../features/chat/useChatSession";
import { getAutopaySessionId, onAutopaySessionId } from "../features/autopay/sessionId";
import type { TraceEvent } from "../features/chat/backend";

const MAX_PROMPT_ATTACHMENTS = 4;
const MAX_PROMPT_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** The routed chat UI. The authenticated session owns conversation and send state. */
export function ChatView({ chat, account, simulationPreview }: { chat: ReturnType<typeof useChatSession>; account?: ReactNode; simulationPreview?: ReactNode }) {
  const { recipient, setRecipient } = useApp();
  const {
    conversations, conversation, current, setCurrent, loading, busy, canSend, supportsUpload, pending, seedReview,
    backend, error, setError, failed, setFailed, load, refresh, deleting,
  } = chat;
  const [input, setInput] = useState("");
  const [autopayAvailable, setAutopayAvailable] = useState(() => !!getAutopaySessionId());
  useEffect(() => onAutopaySessionId((id) => setAutopayAvailable(!!id)), []);
  const [history, setHistory] = useState(false);
  const [actionsId, setActionsId] = useState<string>();
  const [renameTarget, setRenameTarget] = useState<{ id: string; title: string }>();
  const [renameError, setRenameError] = useState("");
  const [renaming, setRenaming] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; title: string }>();
  const [deleteError, setDeleteError] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsError, setSettingsError] = useState("");
  const [advancedMode, setAdvancedMode] = useState(false);
  const [openTraceId, setOpenTraceId] = useState<string>();
  const [traceEvents, setTraceEvents] = useState<Record<string, TraceEvent[]>>({});
  const [traceError, setTraceError] = useState<Record<string, string>>({});
  const activeTurnId = pending?.chatId === current ? pending.turnId : undefined;
  const activeTraceAvailable = pending?.traceAvailable;
  useEffect(() => {
    let cancelled = false;
    void backend.advancedMode?.().then((enabled) => {
      if (!cancelled) setAdvancedMode(enabled);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [backend]);
  useEffect(() => { setOpenTraceId(undefined); }, [current, advancedMode]);
  useEffect(() => {
    if (!openTraceId || !current || !backend.watchTrace) return;
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    void backend.watchTrace(current, openTraceId, (event) => {
      if (cancelled) return;
      setTraceEvents((previous) => {
        const events = previous[openTraceId] ?? [];
        if (events.some((entry) => entry.id === event.id)) return previous;
        return { ...previous, [openTraceId]: [...events, event].sort((a, b) => a.id - b.id) };
      });
    }).then((stop) => {
      if (cancelled) stop();
      else unsubscribe = stop;
    }).catch((error: Error) => {
      if (!cancelled) setTraceError((previous) => ({ ...previous, [openTraceId]: error.message }));
    });
    return () => { cancelled = true; unsubscribe?.(); };
  }, [backend, current, openTraceId]);
  const [attachments, setAttachments] = useState<{ chatId: string; files: File[] }>();
  const selectedFiles = attachments?.chatId === current ? attachments.files : [];
  const end = useRef<HTMLDivElement>(null);
  const initialScroll = useRef(true);
  const attachmentInput = useRef<HTMLInputElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const renameInput = useRef<HTMLInputElement>(null);
  const renameId = renameTarget?.id;
  useEffect(() => {
    if (!renameId) return;
    renameInput.current?.focus();
    renameInput.current?.select();
  }, [renameId]);
  useEffect(() => {
    const field = composer.current;
    if (!field) return;
    field.style.height = "auto";
    field.style.height = `${field.scrollHeight}px`;
  }, [input]);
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

  function newChat() {
    chat.newChat();
    setInput("");
    setAttachments(undefined);
  }
  async function confirmDelete() {
    if (!deleteTarget) return;
    setDeleteError("");
    try {
      if (!await chat.deleteChat(deleteTarget.id)) return;
      setAttachments((value) => value?.chatId === deleteTarget.id ? undefined : value);
      if (current === deleteTarget.id || conversations[0]?.id === deleteTarget.id) setInput("");
      setDeleteTarget(undefined);
      setHistory(false);
    } catch (error) {
      setDeleteError((error as Error).message);
    }
  }

  async function send(text = input, retry = false, files: File[] = selectedFiles) {
    if (!canSend || busy || (!text.trim() && files.length === 0)) return;
    setInput("");
    if (await chat.send(text, retry, files)) {
      if (files.length > 0) setAttachments((value) => value?.chatId === current ? undefined : value);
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
            onClick={() => { setActionsId(undefined); setHistory(true); }}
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
                  if (failed?.chatId === current) void send(failed.text, true, failed.files ?? []);
                  else refresh();
                }}
              />
            )}
            {simulationPreview && <div className="execution-view" aria-label="Reviewed simulation results">{simulationPreview}</div>}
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
        {selectedFiles.length > 0 && (
          <div className="row">
            {selectedFiles.map((file, index) => (
              <div key={`${file.name}-${file.size}-${index}`} className="row">
                <span>{file.name}</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setAttachments((value) => {
                    if (!value || value.chatId !== current) return value;
                    const next = value.files.filter((_, i) => i !== index);
                    return next.length > 0 ? { chatId: current, files: next } : undefined;
                  })}
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
        )}
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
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
          <div className="composer-tools">
          {chat.supportsAutopay && <label className="composer-autopay" title={autopayAvailable ? 'Use your authorized Autopay wallet for this request only' : 'Enable Autopay in Permissions first'}>
            <input type="checkbox" checked={chat.autopayEnabled} disabled={busy || !autopayAvailable}
              onChange={(event) => chat.setAutopayEnabled(event.target.checked)} />
            Use Autopay for this request
          </label>}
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
                multiple
                type="file"
                accept=".png,.jpg,.jpeg,.pdf,image/png,image/jpeg,application/pdf"
                onChange={(event) => {
                  const picked = Array.from(event.currentTarget.files ?? []);
                  event.currentTarget.value = "";
                  if (picked.length === 0) return;
                  const combined = [...selectedFiles, ...picked];
                  if (combined.length > MAX_PROMPT_ATTACHMENTS) {
                    setError(`You can attach at most ${MAX_PROMPT_ATTACHMENTS} files per prompt`);
                    return;
                  }
                  const totalBytes = combined.reduce((sum, f) => sum + f.size, 0);
                  if (totalBytes > MAX_PROMPT_ATTACHMENT_BYTES) {
                    setError("Total attachment size per prompt is limited to 10 MB");
                    return;
                  }
                  setError("");
                  setAttachments({ chatId: current, files: combined });
                }}
              />
              <button className="composer-plus" type="button" aria-label="Attach image or PDF"
                title="Attach image or PDF" disabled={loading || busy || !canSend || selectedFiles.length >= MAX_PROMPT_ATTACHMENTS}
                onClick={() => attachmentInput.current?.click()}>
                <Paperclip size={20} />
              </button>
            </>
          )}
          </div>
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
              disabled={busy || (!input.trim() && selectedFiles.length === 0) || loading || !canSend}
              aria-label="Send message"
              type="submit"
            >
              {busy ? (
                <LoaderCircle size={21} className="spin" />
              ) : (
                <ArrowUp size={22} />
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
      {renameTarget ? (
        <Modal title="Rename conversation" onClose={() => { if (!renaming) setRenameTarget(undefined); }}>
          <form className="chat-rename-form" onSubmit={async (event) => {
            event.preventDefault();
            const title = renameTarget.title.trim();
            if (!title || renaming) return;
            setRenaming(true);
            setRenameError("");
            try {
              await chat.renameChat(renameTarget.id, title);
              setRenameTarget(undefined);
            } catch (error) {
              setRenameError((error as Error).message);
            } finally {
              setRenaming(false);
            }
          }}>
            <label>
              Conversation name
              <input ref={renameInput} required maxLength={60} value={renameTarget.title} disabled={renaming}
                onChange={(event) => setRenameTarget({ ...renameTarget, title: event.target.value })} />
            </label>
            {renameError && <p className="notice warn" role="alert">{renameError}</p>}
            <div className="modal-actions">
              <button type="button" disabled={renaming} onClick={() => setRenameTarget(undefined)}>Cancel</button>
              <button type="submit" className="primary" disabled={renaming || !renameTarget.title.trim()}>
                {renaming ? "Saving…" : "Save"}
              </button>
            </div>
          </form>
        </Modal>
      ) : deleteTarget ? (
        <Modal title="Delete chat?" onClose={() => { if (!deleting) setDeleteTarget(undefined); }}>
          <p>This permanently deletes “{deleteTarget.title}” and its chat history. Transaction activity will be kept.</p>
          {deleteError && <p className="notice warn" role="alert">{deleteError}</p>}
          <div className="modal-actions">
            <button type="button" disabled={deleting} onClick={() => setDeleteTarget(undefined)}>Cancel</button>
            <button type="button" className="chat-delete-button" disabled={busy || loading} onClick={() => void confirmDelete()}>
              {deleting ? "Deleting…" : "Delete chat"}
            </button>
          </div>
        </Modal>
      ) : history && (
        <Modal title="Your conversations" onClose={() => setHistory(false)}>
          <div className="history-list">
            {conversations.map((c) => (
              <div className="history-row" key={c.id}>
                <button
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
                <div className="history-menu" onBlur={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget)) {
                    setActionsId((id) => id === c.id ? undefined : id);
                  }
                }}>
                <button type="button" className="history-options" aria-label={`Options for ${c.title}`}
                  title="Conversation options" aria-expanded={actionsId === c.id}
                  onClick={() => setActionsId((id) => id === c.id ? undefined : c.id)}>
                  <Ellipsis size={18} />
                </button>
                {actionsId === c.id && (
                  <div className="history-actions" role="group" aria-label="Conversation actions">
                    <button type="button" onClick={() => {
                      setActionsId(undefined);
                      setRenameError("");
                      setRenameTarget({ id: c.id, title: c.title.slice(0, 60) });
                    }}><SquarePen size={15} /> Rename</button>
                    <button type="button" className="history-delete-action" disabled={busy || loading} onClick={() => {
                      setActionsId(undefined);
                      setDeleteError("");
                      setDeleteTarget(c);
                    }}><Trash2 size={15} /> Delete</button>
                  </div>
                )}
                </div>
              </div>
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
  const visibleEvents: TraceEvent[] = [];
  const stagePositions = new Map<string, number>();
  for (const event of events) {
    if (event.kind !== 'firewall_stage') {
      visibleEvents.push(event);
      continue;
    }
    const position = stagePositions.get(event.label);
    if (position === undefined) {
      stagePositions.set(event.label, visibleEvents.length);
      visibleEvents.push(event);
    } else {
      visibleEvents[position] = event;
    }
  }
  return (
    <div className="chat-trace">
      <button type="button" className="chat-trace-toggle" aria-expanded={open} onClick={() => setOpenTraceId(open ? undefined : turnId)}>
        <ChevronDown size={14} className={open ? 'open' : ''} />
        {open ? 'Hide activity' : 'View activity'}
      </button>
      {open && <div className="chat-trace-events" aria-live="polite">
        {events.length === 0 && !error && <p className="muted">Loading activity…</p>}
        {error && <p className="notice warn">Could not load activity: {error}</p>}
        {visibleEvents.map((event) => (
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
