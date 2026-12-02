import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowUp, Check, ChevronDown, Copy, Download, FileCode, FileCode2, FileText, LoaderCircle, Paperclip, ShieldCheck, Square, X, Zap } from "lucide-react";
import { appConfig } from "../config/env";
import { useApp } from "../app/AppContext";
import { EthMark, ErrorState, Loading, Modal } from "../components/common/UI";
import { StructuredMessage } from "../components/chat/StructuredMessage";
import type { ContractSend, useChatSession } from "../features/chat/useChatSession";
import { ContractModeHome, type ContractAction } from "../features/contracts/ContractModeHome";
import { ApiError, request } from "../services/apiClient";
import { getAutopaySessionId, onAutopaySessionId } from "../features/autopay/sessionId";
import type { TraceEvent } from "../features/chat/backend";
import { useChatNav } from "../features/chat/chatNav";
import { TraceTimeline } from "../features/chat/TraceTimeline";
import type { ChatAttachment, Message } from "../types";
import { hasEmoji, stripEmoji } from "../features/chat/stripEmoji";
import { ATTACHMENT_ACCEPT, MAX_PROMPT_ATTACHMENTS, attachmentValidationError, namePastedImage } from "../features/chat/attachments";

const SUGGESTIONS = ["Check my balance", "Send ETH", "Recent activity", "Did my last transfer go through?"];

/** GET /contracts/latest: a generated contract's stored source files (contract_artifacts.sources_json). */
interface ContractSource {
  readonly id: string;
  readonly contractType: string;
  readonly origin: "openzeppelin" | "rag" | "user";
  readonly chainId: number;
  readonly createdAt: number;
  readonly sources: Record<string, string>;
  /** Custom contracts only: vulnerability score and the automated tests that failed. */
  readonly risk: null | {
    readonly score: number;
    readonly level: "low" | "medium" | "high";
    readonly testsTotal: number;
    readonly testsPassed: number;
    readonly failedTests: readonly ExplainedTest[];
    readonly securityFindings: readonly { impact: "High" | "Medium"; check: string; description: string }[];
    readonly weaklyTestedFunctions: readonly string[];
    readonly untestedRequirements: readonly string[];
    readonly notes: readonly string[];
    /** Newer reports only: reasons for the score, setup-broken tests, behaviour disclosures. */
    readonly drivers?: readonly string[];
    readonly harnessFailures?: readonly string[];
    /** Newer reports only: setup failures, explained. */
    readonly harnessDetails?: readonly ExplainedTest[];
    readonly disclosures?: readonly string[];
  };
  /** The report exactly as the chat shows it (newer servers only). */
  readonly riskSummary?: readonly string[] | null;
}
/** One report line; "[Kind] ..." and "Should happen:" style labels are shown in bold. */
function ReportLine({ line }: { line: string }) {
  const parts = line.split(/(\[[^\]]+\]|Should happen:|What happened:|Effect on your contract:|What to do:)/);
  return <>{parts.map((p, i) => (i % 2 === 1 ? <strong key={i}>{p.replace(/^\[|\]$/g, "")}{p.startsWith("[") ? ":" : ""}</strong> : p))}</>;
}
/** A failed check, explained for the user (the explanation fields exist on newer reports only). */
interface ExplainedTest {
  readonly name: string;
  readonly meaning: string;
  readonly severity: "high" | "medium" | "low";
  readonly kind?: "security" | "behaviour" | "setup";
  readonly expected?: string;
  readonly actual?: string;
  readonly impact?: string;
  readonly action?: string;
}
const KIND_LABEL = { security: "Security risk in the contract", behaviour: "Contract doesn't do what you asked", setup: "Test setup problem (not a contract bug)" } as const;
function ExplainedTestItem({ t }: { t: ExplainedTest }) {
  return (
    <li>
      <strong>{t.kind ? KIND_LABEL[t.kind] : `[${t.severity}]`}:</strong> {t.meaning}
      {t.expected && (
        <ul>
          <li><strong>What should happen:</strong> {t.expected}</li>
          {t.actual && <li><strong>What happened:</strong> {t.actual}</li>}
          {t.impact && <li><strong>Effect on your contract:</strong> {t.impact}</li>}
          {t.action && <li><strong>What to do:</strong> {t.action}</li>}
        </ul>
      )}
      {" "}<small><code>{t.name}</code></small>
    </li>
  );
}

/** Same test as the server: pasted Solidity goes in a separate field and is never shown to the assistant. */
const SOLIDITY = /\bpragma\s+solidity\b|\b(contract|library|interface|abstract\s+contract)\s+[A-Za-z_]\w*[^{;]*\{/;
const looksLikeSolidity = (t: string) => SOLIDITY.test(t) && /\bfunction\b|\bconstructor\b|\bmapping\b|\bpragma\b/.test(t);
const CODE_BUBBLE = "📄 Contract code submitted (kept private: it is never sent to the AI).";
const ACTION_LABEL: Record<ContractAction, string> = { generate: "Generate", analyze: "Analyze", deploy: "Deploy" };
const PLACEHOLDER: Record<ContractAction, string> = {
  generate: "Describe the smart contract you want…",
  analyze: "Paste Solidity code to analyze, ask about the results, or say \"fix it\"…",
  deploy: "Paste your Solidity code to deploy, or answer the question above…",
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
  // Smart Contract Mode: the contract pipeline (and the Show code button) only work while it is on.
  const [contractMode, setContractMode] = useState<boolean>(loadContractMode);
  const [contract, setContract] = useState<{ loading?: boolean; error?: string; data?: ContractSource } | null>(null);
  const [contractAction, setContractAction] = useState<ContractAction>("generate");
  function toggleContractMode() {
    setContractMode((on) => {
      const next = !on;
      try {
        localStorage.setItem(CONTRACT_MODE_KEY, next ? "on" : "off");
      } catch {
        /* per-viewer convenience only */
      }
      if (!next) {
        setContract(null);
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
  const [autopayAvailable, setAutopayAvailable] = useState(() => !!getAutopaySessionId());
  useEffect(() => onAutopaySessionId((id) => setAutopayAvailable(!!id)), []);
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
    const height = Math.min(Math.max(field.scrollHeight, 24), 200);
    field.style.height = `${height}px`;
    field.style.overflowY = field.scrollHeight > 200 ? "auto" : "hidden";
    setMultiline(height > 40);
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
  async function showContract() {
    if (!current) return;
    setContract({ loading: true });
    try {
      const data = await request<ContractSource>(`/contracts/latest?sessionId=${encodeURIComponent(current)}`);
      setContract({ data });
    } catch (e) {
      setContract({ error: e instanceof ApiError && e.status === 404 ? "No smart contract has been generated in this chat yet." : (e as Error).message });
    }
  }


  const empty = !!conversation && conversation.messages.length === 0 && !pending && !seedReview;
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
      {contract && (
        <Modal title={contract.data ? `Contract code: ${contract.data.contractType} (${contract.data.origin})` : "Contract code"} onClose={() => setContract(null)}>
          {contract.loading && <Loading />}
          {contract.error && <p className="warn">{contract.error}</p>}
          {contract.data?.risk && contract.data.riskSummary?.length ? (
            // Exactly the report the chat shows after the simulation (same server function), line for line.
            <section className={contract.data.risk.level === "low" ? "notice" : "warn"} aria-label="Test and security report">
              <ul>{contract.data.riskSummary.map((line) => <li key={line}><ReportLine line={line} /></li>)}</ul>
            </section>
          ) : contract.data?.risk && (
            <section className={contract.data.risk.level === "low" ? "notice" : "warn"} aria-label="Vulnerability report">
              <p>
                <strong>Overall risk: {contract.data.risk.level}</strong>
                {" "}This is custom, unaudited, AI-generated code. This is an estimate, not a safety guarantee.
              </p>
              {(contract.data.risk.drivers?.length ?? 0) > 0 && (
                <p><strong>Why:</strong> {contract.data.risk.drivers!.join("; ")}.</p>
              )}
              <p>
                {contract.data.risk.testsPassed} of {contract.data.risk.testsTotal - (contract.data.risk.harnessFailures?.length ?? 0)} behaviour tests passed.
                {contract.data.risk.securityFindings.length === 0 &&
                  (contract.data.risk.level === "low"
                    ? " Static analysis (Slither) reported no issues."
                    : " Static analysis (Slither) reported no issues, but that does not make it safe: the risk level comes from the reasons above.")}
              </p>
              {(contract.data.risk.harnessFailures?.length ?? 0) > 0 && (
                <>
                  <p>
                    <strong>Tests that broke in their own setup</strong>: the automatic test failed while preparing, before it checked
                    your contract. This is not evidence of a contract bug and does not change the risk level, but that behaviour is
                    unverified, so try it yourself in the simulation before deploying.
                  </p>
                  {contract.data.risk.harnessDetails?.length
                    ? <ul>{contract.data.risk.harnessDetails.map((t) => <ExplainedTestItem key={t.name} t={t} />)}</ul>
                    : <p>{contract.data.risk.harnessFailures!.join(", ")}</p>}
                </>
              )}
              {(contract.data.risk.disclosures?.length ?? 0) > 0 && (
                <>
                  <p><strong>Behaviour to know before deploying</strong></p>
                  <ul>{contract.data.risk.disclosures!.map((d) => <li key={d}>{d}</li>)}</ul>
                </>
              )}
              {contract.data.risk.failedTests.length > 0 && (
                <>
                  <p><strong>Failed behaviour tests</strong> (possible problems in the contract itself)</p>
                  <ul>
                    {contract.data.risk.failedTests.map((t) => <ExplainedTestItem key={t.name} t={t} />)}
                  </ul>
                </>
              )}
              {contract.data.risk.securityFindings.length > 0 && (
                <>
                  <p><strong>Security scan findings</strong> (automated scanners can report false positives)</p>
                  <ul>
                    {contract.data.risk.securityFindings.map((f, i) => (
                      <li key={`${f.check}-${i}`}>[{f.impact}] <code>{f.check}</code> {f.description}</li>
                    ))}
                  </ul>
                </>
              )}
              {contract.data.risk.weaklyTestedFunctions.length > 0 && (
                <p>Weakly tested (removing a check went unnoticed): {contract.data.risk.weaklyTestedFunctions.join(", ")}</p>
              )}
              {contract.data.risk.untestedRequirements.length > 0 && (
                <p>Requirements without a test: {contract.data.risk.untestedRequirements.join(", ")}</p>
              )}
              {contract.data.risk.notes.map((n) => <p key={n}>{n}</p>)}
              <p>You will be asked to approve or reject the deployment after the simulation.</p>
            </section>
          )}
          {contract.data &&
            Object.entries(contract.data.sources).map(([file, source]) => (
              <div key={file} className="contract-source">
                <div className="row">
                  <strong>{file}</strong>
                  <button type="button" className="text-button" onClick={() => void navigator.clipboard?.writeText(source)}>Copy</button>
                </div>
                <pre style={{ maxHeight: "60vh", overflow: "auto", whiteSpace: "pre", fontSize: 12 }}><code>{source}</code></pre>
              </div>
            ))}
        </Modal>
      )}
      <header className="chat-header">
        <div className="chat-header-left">
          <div className="chat-title">
            Wallet Agent
            {autopay && <span className="mode-pill autopay"><Zap size={12} /> Autopay</span>}
          </div>
          {account}
        </div>
        <div className="chat-header-actions" style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <button
            type="button"
            className={`icon-button contract-mode-toggle${contractMode ? " active" : ""}`}
            aria-pressed={contractMode}
            aria-label="Smart Contract Mode"
            title={contractMode ? "Smart Contract Mode is on (click to turn off)" : "Turn on Smart Contract Mode to create and deploy smart contracts"}
            onClick={toggleContractMode}
            style={contractMode ? { width: "auto", padding: "0 10px", gap: 6, display: "inline-flex", alignItems: "center", background: "var(--accent-soft, #e6ecff)", color: "var(--accent, #3d5afe)" } : { width: "auto", padding: "0 10px", gap: 6, display: "inline-flex", alignItems: "center" }}
          >
            <FileCode2 size={18} />
            <span style={{ fontSize: 13 }}>Smart Contract Mode: {contractMode ? "On" : "Off"}</span>
          </button>
          {contractMode && (
            <button
              className="icon-button"
              aria-label="Show code"
              title="Show code: the smart contract generated in this chat, with its test results"
              disabled={!current}
              onClick={() => void showContract()}
            >
              <FileCode size={20} />
            </button>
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
              <ContractModeHome onPick={pickContractAction} />
            ) : empty ? (
              <div className="empty-chat-state">
                <EthMark className="empty-chat-mark" />
                <h2>How can I help you today?</h2>
              </div>
            ) : (
              conversation.messages.map((message, index) => (
                <MessageRow key={message.id} message={message} previous={conversation.messages[index - 1]} onReply={(text) => void send(text)} token={token}>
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
                <div className="assistant-avatar working"><EthMark /></div>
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
                <div className="assistant-avatar"><EthMark /></div>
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
        {contractMode && (
          <div role="radiogroup" aria-label="Smart contract action" style={{ display: "flex", gap: 8, marginBottom: 8, flexWrap: "wrap" }}>
            {(["generate", "analyze", "deploy"] as const).map((a) => (
              <button
                key={a}
                type="button"
                role="radio"
                aria-checked={contractAction === a}
                className={contractAction === a ? "primary" : "text-button"}
                onClick={() => pickContractAction(a)}
                disabled={busy}
              >
                {ACTION_LABEL[a]}
              </button>
            ))}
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
                autopay={autopay}
                autopayAvailable={autopayAvailable}
                disabled={busy}
                onChange={(next) => chat.setAutopayEnabled(next)}
                onSetUpAutopay={() => setPage("Settings", "permissions")}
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
                : autopay ? "Autopay signs within your budget and per-transaction limit" : "You approve every transaction")}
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
  const text = message.content.map((part) => ("text" in part ? part.text : "")).filter(Boolean).join("\n\n");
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
      <div className="assistant-avatar"><EthMark /></div>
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
          await navigator.clipboard.writeText(text);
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

function latestStep(events?: TraceEvent[]) {
  if (!events?.length) return "";
  const running = [...events].reverse().find((event) => event.status === "running");
  return (running ?? events[events.length - 1]).label;
}

function ModeMenu({ autopay, autopayAvailable, disabled, onChange, onSetUpAutopay }: {
  autopay: boolean;
  autopayAvailable: boolean;
  disabled: boolean;
  onChange: (autopay: boolean) => void;
  onSetUpAutopay: () => void;
}) {
  const [open, setOpen] = useState(false);
  const options = [
    { autopay: false, icon: ShieldCheck, title: "Standard", text: "You review and sign every transaction in your wallet" },
    { autopay: true, icon: Zap, title: "Autopay", text: "Executes within your budget and per-transaction limit" },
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
        {autopay ? "Autopay" : "Standard"}
        <ChevronDown size={14} />
      </button>
      {open && (
        <div className="popover-menu mode-popover" role="menu">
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
                onClick={() => {
                  onChange(option.autopay);
                  setOpen(false);
                }}
              >
                <option.icon size={16} />
                <span className="mode-option-text">
                  <strong>{option.title}</strong>
                  <small>{unavailable ? "Turn on Autopay in Settings → Permissions first" : option.text}</small>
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
  // A firewall stage reports several times (running, then its result): show each stage once, latest status.
  const events: TraceEvent[] = [];
  const stagePositions = new Map<string, number>();
  for (const event of allEvents) {
    if (event.kind !== 'firewall_stage') { events.push(event); continue; }
    const position = stagePositions.get(event.label);
    if (position === undefined) { stagePositions.set(event.label, events.length); events.push(event); }
    else events[position] = event;
  }
  return (
    <div className="trace-steps">
      <button type="button" className="trace-toggle" aria-expanded={open} onClick={onToggle}>
        <ChevronDown size={14} className={open ? "open" : ""} />
        {open ? "Hide steps" : events.length ? `${events.length} steps` : "Show steps"}
      </button>
      {open && (
        <>
          {events.length === 0 && !error && <p className="trace-empty">Loading steps…</p>}
          {error && <p className="notice warn">Could not load steps: {error}</p>}
          {events.length > 0 && <TraceTimeline events={events} live={live} />}
        </>
      )}
    </div>
  );
}
