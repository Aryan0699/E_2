import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUp, Check, ChevronDown, Copy, Download, FileCode2, FileText, LoaderCircle, Paperclip, ShieldCheck, Square, X, Zap } from "lucide-react";
import { appConfig } from "../config/env";
import { useApp } from "../app/AppContext";
import { ErrorState, Loading, SanctumLogo } from "../components/common/UI";
import { StructuredMessage } from "../components/chat/StructuredMessage";
import type { ContractSend, useChatSession } from "../features/chat/useChatSession";
import { ContractModeHome, type ContractAction } from "../features/contracts/ContractModeHome";
import { ContractReportCard } from "../features/contracts/ContractReport";
import { useAutopayReady } from "../features/autopay/availability";
import type { TraceEvent } from "../features/chat/backend";
import { useChatNav } from "../features/chat/chatNav";
import { TraceTimeline } from "../features/chat/TraceTimeline";
import type { ChatAttachment, Message } from "../types";
import { hasEmoji, stripEmoji } from "../features/chat/stripEmoji";
import { ATTACHMENT_ACCEPT, MAX_PROMPT_ATTACHMENTS, attachmentValidationError, namePastedImage } from "../features/chat/attachments";
import { copyMessageText } from "../features/chat/copyMessage";

const SUGGESTIONS = ["Check my balance", "Send ETH", "Recent activity", "Did my last transfer go through?"];

/** Same test as the server: pasted Solidity goes in a separate field and is never shown to the assistant. */
const SOLIDITY = /\bpragma\s+solidity\b|\b(contract|library|interface|abstract\s+contract)\s+[A-Za-z_]\w*[^{;]*\{/;
const looksLikeSolidity = (t: string) => SOLIDITY.test(t) && /\bfunction\b|\bconstructor\b|\bmapping\b|\bpragma\b/.test(t);
const CODE_BUBBLE = "📄 Contract code submitted (kept private: it is never sent to the AI).";
const ACTION_LABEL: Record<ContractAction, string> = { generate: "Generate", analyze: "Analyze", deploy: "Deploy" };
const PLACEHOLDER: Record<ContractAction, string> = {
  generate: "Describe the contract you want…",
  analyze: "Paste Solidity code to analyze…",
  deploy: "Paste Solidity code to deploy…",
};

const CONTRACT_MODE_KEY = "chat.smartContractMode";
function loadContractMode(): boolean {
  try {
    return localStorage.getItem(CONTRACT_MODE_KEY) === "on";
  } catch {
    return false;
  }
}

/** The routed chat UI. The authenticated session owns conversation and send state. */
/**
 * `reviewOpen`: a transaction in this chat is still waiting for the user (review, approve/reject, signing). The
 * next prompt stays locked until it reaches a final state, so a new request cannot start beside an unfinished one.
 */
export function ChatView({ chat, account, simulationPreview, ticketCard, reviewOpen = false, token }: { chat: ReturnType<typeof useChatSession>; account?: ReactNode; simulationPreview?: ReactNode; ticketCard?: ReactNode; reviewOpen?: boolean; token?: string }) {
  const { recipient, setRecipient, setPage } = useApp();
  const { advancedMode } = useChatNav();
  // Smart Contract Mode: the contract pipeline only works while it is on. A contract's code is reached through the
  // "Show code" button on its own report card, under the reply that produced it, not from the chat header.
  const [contractMode, setContractMode] = useState<boolean>(loadContractMode);
  const [contractAction, setContractAction] = useState<ContractAction>("generate");
  function toggleContractMode() {
    setContractMode((on) => {
      const next = !on;
      try {
        localStorage.setItem(CONTRACT_MODE_KEY, next ? "on" : "off");
      } catch {
        /* per-viewer convenience only */
      }
      return next;
    });
  }
  const {
    conversation, current, loading, busy, canSend, supportsUpload, pending, seedReview,
    backend, error, setError, failed, load, refresh,
  } = chat;
  const [inputs, setInputs] = useState<Record<string, string>>({});
  const input = inputs[current] ?? "";
  /** Shown for a few seconds after emoji were removed from the message box. */
  const [emojiRemoved, setEmojiRemoved] = useState(false);
  useEffect(() => {
    if (!emojiRemoved) return;
    const timer = setTimeout(() => setEmojiRemoved(false), 4000);
    return () => clearTimeout(timer);
  }, [emojiRemoved]);
  // The Autopay option is usable only when this chain has the user's own active, un-paused vault.
  const autopayAvailable = useAutopayReady();
  const [openTraceId, setOpenTraceId] = useState<string>();
  const [traceEvents, setTraceEvents] = useState<Record<string, TraceEvent[]>>({});
  const [traceError, setTraceError] = useState<Record<string, string>>({});
  const activeTurnId = pending?.chatId === current ? pending.turnId : undefined;
  const activeTraceAvailable = pending?.traceAvailable;
  useEffect(() => { setOpenTraceId(undefined); }, [current, advancedMode]);
  const prevActiveTurnId = useRef<string | undefined>(undefined);
  // While a reply is running in advanced mode, follow its trace so the live steps show;
  // once the response completes, collapse the steps automatically.
  useEffect(() => {
    const finishedTurnId = prevActiveTurnId.current;
    if (advancedMode && activeTurnId && activeTraceAvailable) {
      setOpenTraceId(activeTurnId);
    } else if (!activeTurnId && finishedTurnId) {
      setOpenTraceId((currentOpen) => (currentOpen === finishedTurnId ? undefined : currentOpen));
    }
    prevActiveTurnId.current = activeTurnId;
  }, [advancedMode, activeTurnId, activeTraceAvailable]);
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
  const [attachments, setAttachments] = useState<Record<string, { files: File[]; error?: string }>>({});
  const selectedFiles = attachments[current]?.files ?? [];
  const attachmentError = attachments[current]?.error;
  const canAttach = supportsUpload && canSend && !busy;
  const [draggingFiles, setDraggingFiles] = useState(false);
  const dragDepth = useRef(0);
  function addAttachments(files: File[]) {
    if (!canAttach || files.length === 0) return;
    setAttachments((previous) => {
      const existing = previous[current]?.files ?? [];
      const combined = [...existing, ...files];
      const error = attachmentValidationError(combined);
      return { ...previous, [current]: error ? { files: existing, error } : { files: combined } };
    });
  }
  const end = useRef<HTMLDivElement>(null);
  const initialScroll = useRef(true);
  const attachmentInput = useRef<HTMLInputElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const field = composer.current;
    if (!field) return;
    // Measure from zero so the box shrinks back; one line stays one line.
    field.style.height = "0px";
    const height = Math.min(Math.max(field.scrollHeight, 34), 200);
    field.style.height = `${height}px`;
    field.style.overflowY = field.scrollHeight > 200 ? "auto" : "hidden";
    setMultiline(height > 48);
  }, [input]);
  const [multiline, setMultiline] = useState(false);
  const progress = pending?.chatId === current ? pending.progress : "";
  useEffect(() => {
    if (conversation && initialScroll.current) initialScroll.current = false;
    else end.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [conversation]);
  useEffect(() => {
    if (recipient) {
      setInputs((previous) => ({ ...previous, [current]: `Send 0.1 ETH to ${recipient}` }));
      setRecipient("");
      composer.current?.focus();
    }
  }, [current, recipient, setRecipient]);

  const setInput = (value: string) => setInputs((previous) => ({ ...previous, [current]: value }));
  async function send(text = input, retry = false, files: File[] = selectedFiles, contractOverride?: ContractSend) {
    // Pasted code is sent as-is in its own field (never altered, never shown to the assistant).
    const isCode = !contractOverride && looksLikeSolidity(text.trim());
    if (!isCode) text = stripEmoji(text);
    if (!canSend || busy || reviewOpen || (!text.trim() && files.length === 0)) return;
    let contractSend = contractOverride;
    if (!contractSend) {
      const action: ContractAction = isCode && contractAction === "generate" ? "analyze" : contractAction;
      if (contractMode && action !== contractAction) setContractAction(action);
      contractSend = { mode: contractMode, ...(contractMode ? { action } : {}), ...(isCode ? { code: text.trim(), displayText: CODE_BUBBLE } : {}) };
    }
    if (!retry) {
      setInputs((previous) => ({ ...previous, [current]: "" }));
      setAttachments((previous) => ({ ...previous, [current]: { files: [] } }));
    }
    await chat.send(contractSend.code !== undefined ? "(contract code)" : text, retry, files, contractSend);
  }
  /** Smart Contract Mode's three entry points. */
  function pickContractAction(action: ContractAction) {
    setContractAction(action);
    setInput(action === "generate" ? "Create a smart contract that " : "");
    composer.current?.focus();
  }

  const [clearedCounts, setClearedCounts] = useState<Record<string, number>>({});
  const visibleMessages = conversation ? conversation.messages.slice(clearedCounts[conversation.id] ?? 0) : [];
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "k") return;
      if (!conversation || pending?.chatId === current || seedReview) return;
      event.preventDefault();
      setClearedCounts((previous) => ({ ...previous, [conversation.id]: conversation.messages.length }));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [conversation, current, pending, seedReview]);

  const empty = !!conversation && visibleMessages.length === 0 && !pending && !seedReview;
  const autopay = chat.autopayEnabled;

  return (
    <div
      className={`chat-page ${empty ? "is-empty" : ""}`}
      onDragEnter={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        dragDepth.current++;
        setDraggingFiles(true);
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = canAttach ? "copy" : "none";
      }}
      onDragLeave={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        dragDepth.current = Math.max(0, dragDepth.current - 1);
        if (dragDepth.current === 0) setDraggingFiles(false);
      }}
      onDrop={(event) => {
        if (event.dataTransfer.files.length === 0 && !event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        dragDepth.current = 0;
        setDraggingFiles(false);
        addAttachments(Array.from(event.dataTransfer.files));
      }}
    >

      <header className="chat-header">
        <div className="chat-header-left">
          <div className="chat-title">
            Sanctum
          </div>
          {account}
        </div>
        {/* The modes in effect for this chat, always visible: how transactions are approved, and contract mode. */}
        <div className="chat-header-right" aria-label="Active modes">
          <span className={`mode-pill${autopay ? " autopay" : ""}`} title={autopay
            ? "Autopay: plain transfers run from your vault within its on-chain limits"
            : "Manual approval: you review and sign every transaction in your wallet"}>
            {autopay ? <Zap size={12} /> : <ShieldCheck size={12} />}
            {autopay ? "Autopay" : "Manual approval"}
          </span>
          {contractMode && (
            <span className="mode-pill contract" title="Smart Contract Mode is on: generate, analyze and deploy contracts">
              <FileCode2 size={12} /> Contract mode
            </span>
          )}
        </div>
      </header>
      <div className="chat-scroll">
        {loading ? (
          <Loading />
        ) : !conversation ? (
          <ErrorState error={error || "Unable to load conversation"} retry={() => void load()} />
        ) : !canSend && conversation.messages.length === 0 ? (
          <Loading />
        ) : (
          <div className="messages">
            {empty && contractMode ? (
              <ContractModeHome selected={contractAction} onPick={pickContractAction} />
            ) : empty ? (
              <div className="empty-chat-state">
                <SanctumLogo className="empty-chat-mark" />
                <h2>How can I help you today?</h2>
              </div>
            ) : (
              visibleMessages.map((message, index) => (
                <MessageRow key={message.id} message={message} previous={visibleMessages[index - 1]} onReply={(text) => void send(text)} token={token}>
                  {/* The report belongs to the contract THIS reply generated, so it keeps opening that contract's
                      code even after a later turn generates another one. */}
                  {message.role === "assistant" && message.contractArtifactId && (
                    <ContractReportCard artifactId={message.contractArtifactId} />
                  )}
                  {advancedMode && message.role === "assistant" && message.turnId && message.traceAvailable && (
                    <TraceSteps
                      turnId={message.turnId}
                      open={openTraceId === message.turnId}
                      onToggle={() => setOpenTraceId(openTraceId === message.turnId ? undefined : message.turnId)}
                      events={traceEvents[message.turnId] ?? []}
                      error={traceError[message.turnId]}
                    />
                  )}
                </MessageRow>
              ))
            )}
            {pending?.chatId === current && (
              <div className="message-row assistant">
                <div className="assistant-avatar working"><SanctumLogo /></div>
                <div className="message-content">
                  <LiveStatus
                    text={latestStep(traceEvents[activeTurnId ?? ""]) || progress || "Thinking"}
                  />
                  {advancedMode && activeTraceAvailable && activeTurnId && (
                    <TraceSteps
                      turnId={activeTurnId}
                      open={openTraceId === activeTurnId}
                      onToggle={() => setOpenTraceId(openTraceId === activeTurnId ? undefined : activeTurnId)}
                      events={traceEvents[activeTurnId] ?? []}
                      error={traceError[activeTurnId]}
                      live
                    />
                  )}
                </div>
              </div>
            )}
            {seedReview?.chatId === current && (
              <div className="message-row assistant">
                <div className="assistant-avatar"><SanctumLogo /></div>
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
                {...(/Settings → API keys/.test(error) ? { action: { label: "Open API keys", onClick: () => setPage("Settings", "developer") } } : {})}
                retry={() => {
                  setError("");
                  if (failed?.chatId === current) void send(failed.text, true, failed.files ?? [], failed.contract);
                  else refresh();
                }}
              />
            )}
            {simulationPreview && <div className="execution-view" aria-label="Reviewed simulation results">{simulationPreview}</div>}
            {ticketCard && <div className="execution-view chat-ticket" aria-label="Transaction review">{ticketCard}</div>}
            <div ref={end} />
          </div>
        )}
      </div>
      <div className="composer-wrap">
        {pending?.chatId === current && (
          <div className="agent-status-chip" aria-hidden>
            <span className="pulse-dot" /> Agent working · {latestStep(traceEvents[activeTurnId ?? ""]) || progress || "Thinking"}
          </div>
        )}
        <form
          className={`composer ${multiline || selectedFiles.length > 0 ? "multiline" : ""}${draggingFiles && canAttach ? " composer-drop-active" : ""}`}
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          {selectedFiles.map((file, index) => (
            <div key={`${file.name}-${file.size}-${index}`} className="composer-attachment">
              <Paperclip size={14} />
              <span>{file.name}</span>
              <button type="button" className="icon-button" aria-label={`Remove ${file.name}`} disabled={busy}
                onClick={() => setAttachments((previous) => ({
                  ...previous, [current]: { files: selectedFiles.filter((_, i) => i !== index) },
                }))}>
                <X size={14} />
              </button>
            </div>
          ))}
          <div className="composer-bar">
            <div className="composer-tools">
              {supportsUpload && (
                <>
                  <input
                    ref={attachmentInput}
                    hidden
                    multiple
                    type="file"
                    accept={ATTACHMENT_ACCEPT}
                    onChange={(event) => {
                      const picked = Array.from(event.currentTarget.files ?? []);
                      event.currentTarget.value = "";
                      addAttachments(picked);
                    }}
                  />
                  <button className="composer-icon" type="button" aria-label="Attach image or PDF"
                    title="Attach PNG, JPG, JPEG, or PDF. You can also paste an image or drop files into chat."
                    disabled={!canAttach || selectedFiles.length >= MAX_PROMPT_ATTACHMENTS}
                    onClick={() => attachmentInput.current?.click()}>
                    <Paperclip size={18} />
                  </button>
                </>
              )}
            </div>
            <textarea
              ref={composer}
              rows={1}
              value={input}
              onPaste={(event) => {
                if (!canAttach) return;
                const images = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith("image/"));
                if (images.length === 0) return;
                event.preventDefault();
                addAttachments(images.map(namePastedImage));
                const pastedText = event.clipboardData.getData("text/plain");
                if (pastedText) {
                  const field = event.currentTarget;
                  const start = field.selectionStart;
                  const end = field.selectionEnd;
                  setInput(`${input.slice(0, start)}${pastedText}${input.slice(end)}`);
                  requestAnimationFrame(() => {
                    field.setSelectionRange(start + pastedText.length, start + pastedText.length);
                  });
                }
              }}
              onChange={(e) => {
                const value = e.target.value;
                if (hasEmoji(value)) {
                  setEmojiRemoved(true);
                  setInputs((previous) => ({ ...previous, [current]: stripEmoji(value) }));
                } else {
                  setInputs((previous) => ({ ...previous, [current]: value }));
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void send();
                }
              }}
              placeholder={contractMode ? PLACEHOLDER[contractAction] : "Ask anything"}
              aria-label="Message your wallet assistant"
              disabled={loading}
            />
            {chat.supportsAutopay && (
              <ModeMenu
                contractMode={contractMode}
                onToggleContractMode={toggleContractMode}
                contractAction={contractAction}
                onPickContractAction={(a) => { setContractAction(a); composer.current?.focus(); }}
                autopay={autopay}
                autopayAvailable={autopayAvailable}
                disabled={busy}
                onChange={(next) => chat.setAutopayEnabled(next)}
                onSetUpAutopay={() => setPage("Settings", "autopay")}
              />
            )}
            {pending ? (
              <button className="send-button stop" type="button" aria-label="Stop the reply" title="Stop the reply"
                onClick={() => pending.controller.abort()}>
                <Square size={14} fill="currentColor" />
              </button>
            ) : (
              <button
                className="send-button"
                disabled={busy || reviewOpen || (!input.trim() && selectedFiles.length === 0) || loading || !canSend}
                aria-label="Send message"
                type="submit"
              >
                {busy ? <LoaderCircle size={18} className="spin" /> : <ArrowUp size={18} />}
              </button>
            )}
          </div>
        </form>
        {empty && (
          <div className="suggestion-chips">
            {SUGGESTIONS.map((text) => (
              <button key={text} type="button" disabled={!canSend || busy} onClick={() => void send(text)}>
                {text}
              </button>
            ))}
          </div>
        )}
        <div className="composer-caption">
          {attachmentError && <span role="alert">{attachmentError}</span>}
          {!attachmentError && (draggingFiles && canAttach
            ? `Drop up to ${MAX_PROMPT_ATTACHMENTS} PNG, JPG, JPEG, or PDF files`
            : emojiRemoved
              ? "Emoji aren't supported in messages, so they were removed"
              : reviewOpen
                ? "Finish the transaction above (approve, reject or sign) before sending another message"
                : autopay ? "Autopay pays allowlisted recipients from your vault, within its on-chain limits" : "You approve every transaction")}
        </div>
      </div>
    </div>
  );
}

/** A centred time label before the first message and after a gap of 30 minutes or more. */
function TimeSeparator({ message, previous }: { message: Message; previous?: Message }) {
  const at = Date.parse(message.timestamp);
  if (Number.isNaN(at)) return null;
  const before = previous ? Date.parse(previous.timestamp) : NaN;
  if (!Number.isNaN(before) && at - before < 30 * 60_000) return null;
  const date = new Date(at);
  const time = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const today = new Date().toDateString() === date.toDateString();
  const day = today ? "Today" : date.toLocaleDateString([], { month: "short", day: "numeric", year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric" });
  return (
    <div className={`time-separator ${previous ? "" : "first"}`}>
      <span>{previous ? (today ? time : `${day} · ${time}`) : `${day} · ${time}`}</span>
    </div>
  );
}

function MessageRow({ message, previous, onReply, token, children }: { message: Message; previous?: Message; onReply: (text: string) => void; token?: string; children?: ReactNode }) {
  const text = copyMessageText(message);
  const separator = message.role === "user" ? <TimeSeparator message={message} previous={previous} /> : null;
  if (message.role === "user") {
    return (
      <>
        {separator}
        <div className="message-row user">
          <div className="message-content">
            {message.attachments?.length ? <MessageAttachments attachments={message.attachments} token={token} /> : null}
            {message.content.map((part, i) => <StructuredMessage key={`${message.id}-${i}`} content={part} onReply={onReply} />)}
            {text && (
              <div className="message-actions user-actions">
                <CopyText text={text} label="Copy prompt" />
              </div>
            )}
          </div>
        </div>
      </>
    );
  }
  return (
    <div className="message-row assistant">
      <div className="assistant-avatar"><SanctumLogo /></div>
      <div className="message-content">
        {message.content.map((part, i) => <StructuredMessage key={`${message.id}-${i}`} content={part} onReply={onReply} />)}
        {text && (
          <div className="message-actions">
            <CopyText text={text} />
          </div>
        )}
        {children}
      </div>
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function useAuthenticatedAttachmentUrl(attachment: ChatAttachment, token?: string) {
  const [state, setState] = useState<{ url?: string; error: boolean }>({ error: false });
  useEffect(() => {
    if (attachment.localFile) {
      const url = URL.createObjectURL(attachment.localFile);
      setState({ url, error: false });
      return () => URL.revokeObjectURL(url);
    }
    if (!attachment.id || !token) return;
    let cancelled = false;
    let objectUrl: string | undefined;
    const abort = new AbortController();
    setState({ url: undefined, error: false });
    void fetch(`${appConfig.apiUrl.replace(/\/$/, "")}/chat/attachments/${encodeURIComponent(attachment.id)}`, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
      signal: abort.signal,
    })
      .then((res) => (res.ok ? res.blob() : Promise.reject(new Error("Could not load attachment"))))
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setState({ url: objectUrl, error: false });
      })
      .catch(() => {
        if (!cancelled && !abort.signal.aborted) setState({ url: undefined, error: true });
      });
    return () => {
      cancelled = true;
      abort.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [attachment.id, attachment.localFile, token]);
  return state;
}

function ImageAttachmentThumb({ attachment, token }: { attachment: ChatAttachment; token?: string }) {
  const { url: src, error } = useAuthenticatedAttachmentUrl(attachment, token);
  const [zoomed, setZoomed] = useState(false);
  return (
    <>
      <button
        type="button"
        className="attachment-thumb"
        onClick={() => src && setZoomed(true)}
        title={attachment.filename}
        disabled={!src}
      >
        {src ? (
          <img src={src} alt={attachment.filename} />
        ) : (
          <span className="attachment-thumb-loading">{error ? "Image unavailable" : "Loading…"}</span>
        )}
      </button>
      {zoomed && src && (
        <div className="attachment-lightbox" role="dialog" aria-modal="true" aria-label={attachment.filename} onClick={() => setZoomed(false)}>
          <button type="button" className="icon-button attachment-lightbox-close" aria-label="Close preview" onClick={() => setZoomed(false)}>
            <X size={20} />
          </button>
          <img src={src} alt={attachment.filename} onClick={(e) => e.stopPropagation()} />
        </div>
      )}
    </>
  );
}

function PdfAttachmentCard({ attachment, token }: { attachment: ChatAttachment; token?: string }) {
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState(false);

  async function download() {
    if (downloading) return;
    setDownloading(true);
    setError(false);
    try {
      let blob: Blob | undefined = attachment.localFile;
      if (!blob && attachment.id && token) {
        const res = await fetch(`${appConfig.apiUrl.replace(/\/$/, "")}/chat/attachments/${encodeURIComponent(attachment.id)}?download=1`, {
          headers: { Authorization: `Bearer ${token}` },
          cache: "no-store",
        });
        if (!res.ok) throw new Error("Download failed");
        blob = await res.blob();
      }
      if (!blob) return;
      const href = URL.createObjectURL(blob);
      setTimeout(() => URL.revokeObjectURL(href), 1000);
      const a = document.createElement("a");
      a.href = href;
      a.download = attachment.filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch {
      setError(true);
    } finally {
      setDownloading(false);
    }
  }

  return (
    <div className="attachment-pdf-card">
      <span className="attachment-pdf-icon" aria-hidden><FileText size={18} /></span>
      <span className="attachment-pdf-meta">
        <strong>{attachment.filename}</strong>
        <small>{error ? "File unavailable" : `${attachmentTypeLabel(attachment.mimeType)} · ${formatBytes(attachment.sizeBytes)}`}</small>
      </span>
      <button
        type="button"
        className="icon-button attachment-pdf-download"
        aria-label={`Download ${attachment.filename}`}
        title={`Download ${attachment.filename}`}
        disabled={downloading || (!attachment.localFile && (!attachment.id || !token))}
        onClick={() => void download()}
      >
        <Download size={16} />
      </button>
    </div>
  );
}

function attachmentTypeLabel(mimeType: string): string {
  if (mimeType === "application/pdf") return "PDF";
  if (mimeType === "text/plain") return "TXT";
  if (mimeType === "text/markdown") return "MD";
  if (mimeType === "application/json") return "JSON";
  return "FILE";
}

function MessageAttachments({ attachments, token }: { attachments: readonly ChatAttachment[]; token?: string }) {
  return (
    <div className="message-attachments">
      {attachments.map((att, index) =>
        att.mimeType.startsWith("image/") ? (
          <ImageAttachmentThumb key={`${att.id || att.filename}-${index}`} attachment={att} token={token} />
        ) : (
          <PdfAttachmentCard key={`${att.id || att.filename}-${index}`} attachment={att} token={token} />
        ),
      )}
    </div>
  );
}

function CopyText({ text, label = "Copy reply" }: { text: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="icon-button"
      aria-label={copied ? "Copied" : label}
      title={copied ? "Copied" : label}
      onClick={async () => {
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
          } else {
            const field = document.createElement("textarea");
            field.value = text;
            field.style.position = "fixed";
            field.style.opacity = "0";
            document.body.appendChild(field);
            field.select();
            const success = document.execCommand("copy");
            field.remove();
            if (!success) throw new Error("Copy unavailable");
          }
          setCopied(true);
          setTimeout(() => setCopied(false), 1600);
        } catch {
          setCopied(false);
        }
      }}
    >
      {copied ? <Check size={15} /> : <Copy size={15} />}
    </button>
  );
}

/** Claude-style single line showing the latest step while the agent works. */
function LiveStatus({ text }: { text: string }) {
  return (
    <div className="live-status" role="status" aria-live="polite">
      <span className="shimmer-text">{text.endsWith("…") ? text : `${text}…`}</span>
    </div>
  );
}

/** The newest trace step while it is still running; otherwise the live status label (e.g. "Planning") wins. */
function latestStep(events?: TraceEvent[]) {
  const latest = events?.at(-1);
  return latest?.status === "running" ? latest.label : "";
}

function ModeMenu({ autopay, autopayAvailable, disabled, onChange, onSetUpAutopay, contractMode, onToggleContractMode, contractAction, onPickContractAction }: {
  autopay: boolean;
  autopayAvailable: boolean;
  disabled: boolean;
  onChange: (autopay: boolean) => void;
  onSetUpAutopay: () => void;
  contractMode: boolean;
  onToggleContractMode: () => void;
  contractAction: ContractAction;
  onPickContractAction: (action: ContractAction) => void;
}) {
  const [open, setOpen] = useState(false);
  const options = [
    { autopay: false, icon: ShieldCheck, title: "Manual approval", text: "You review and sign every transaction in your wallet" },
    { autopay: true, icon: Zap, title: "Autopay", text: "Plain transfers from your vault, within its on-chain limits" },
  ];
  return (
    <div className="mode-menu" onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
      <button
        type="button"
        className={`mode-chip ${autopay ? "autopay" : ""}`}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
      >
        {autopay ? <Zap size={14} /> : <ShieldCheck size={14} />}
        {autopay ? "Autopay" : "Manual approval"}
        <ChevronDown size={14} />
      </button>
      {open && (
        <div className="popover-menu mode-popover" role="menu">
          <div className="mode-menu-title">Modes</div>
          {options.map((option) => {
            const unavailable = option.autopay && !autopayAvailable;
            const selected = option.autopay === autopay;
            return (
              <button
                key={option.title}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                disabled={unavailable}
                className={selected ? "selected" : ""}
                onClick={() => {
                  onChange(option.autopay);
                  setOpen(false);
                }}
              >
                <option.icon size={18} />
                <span className="mode-option-text">
                  <strong>{option.title}</strong>
                  <small>{unavailable ? "Set up, resume or top up Autopay in Settings → Autopay" : option.text}</small>
                </span>
                {selected && <Check size={16} />}
              </button>
            );
          })}
          {!autopayAvailable && (
            <button type="button" role="menuitem" className="mode-setup" onClick={() => { setOpen(false); onSetUpAutopay(); }}>
              Set up Autopay
            </button>
          )}
          <div className="mode-divider" role="separator" />
          {/* Settings rows (not modes): a switch, and the menu stays open while they change. */}
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={contractMode}
            className={`mode-setting${contractMode ? " active" : ""}`}
            onClick={onToggleContractMode}
          >
            <FileCode2 size={18} />
            <span className="mode-setting-label">Smart Contract Mode</span>
            <span className={`mode-switch${contractMode ? " on" : ""}`} aria-hidden><span /></span>
          </button>
          {contractMode && (
            <div className="mode-setting mode-setting-static">
              <span className="mode-setting-label">Action</span>
              <span className="mode-segments" role="radiogroup" aria-label="Smart contract action">
                {(["generate", "analyze", "deploy"] as const).map((a) => (
                  <button key={a} type="button" role="radio" aria-checked={contractAction === a}
                    className={contractAction === a ? "on" : ""} onClick={() => onPickContractAction(a)}>
                    {ACTION_LABEL[a]}
                  </button>
                ))}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** Advanced mode: the turn's execution steps as a quiet timeline (done ✓, current ●, failed ✕). */
function TraceSteps({ open, onToggle, events: allEvents, error, live }: {
  turnId: string;
  open: boolean;
  onToggle: () => void;
  events: TraceEvent[];
  error?: string;
  live?: boolean;
}) {
  // Keep repeated scans (for example after seed-word review); TraceTimeline pairs each running event with its result.
  return (
    <div className="trace-steps">
      <button type="button" className="trace-toggle" aria-expanded={open} onClick={onToggle}>
        <ChevronDown size={14} className={open ? "open" : ""} />
        {open ? "Hide steps" : allEvents.length ? `${allEvents.length} steps` : "Show steps"}
      </button>
      {open && (
        <>
          {allEvents.length === 0 && !error && <p className="trace-empty">Loading steps…</p>}
          {error && <p className="notice warn">Could not load steps: {error}</p>}
          {allEvents.length > 0 && <TraceTimeline events={allEvents} live={live} />}
        </>
      )}
    </div>
  );
}
