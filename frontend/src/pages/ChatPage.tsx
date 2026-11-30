import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowDown,
  History,
  LoaderCircle,
  Plus,
  Send,
  Square,
  User,
  MessageSquare,
  SquarePen,
  FileCode,
} from "lucide-react";
import { ApiError, request } from "../services/apiClient";

/** GET /contracts/latest: a generated contract's stored source files (contract_artifacts.sources_json). */
interface ContractSource {
  readonly id: string;
  readonly contractType: string;
  readonly origin: "openzeppelin" | "rag";
  readonly chainId: number;
  readonly createdAt: number;
  readonly sources: Record<string, string>;
  /** Custom contracts only: vulnerability score and the automated tests that failed. */
  readonly risk: null | {
    readonly score: number;
    readonly level: "low" | "medium" | "high";
    readonly testsTotal: number;
    readonly testsPassed: number;
    readonly failedTests: readonly { name: string; meaning: string; severity: "high" | "medium" | "low" }[];
    readonly securityFindings: readonly { impact: "High" | "Medium"; check: string; description: string }[];
    readonly weaklyTestedFunctions: readonly string[];
    readonly untestedRequirements: readonly string[];
    readonly notes: readonly string[];
  };
}
import type { Conversation } from "../types";
import { useApp } from "../app/AppContext";
import { parseCurrentRoute, navigateToChat } from "../app/router";
import { EthMark, ErrorState, Loading, Modal } from "../components/common/UI";
import { StructuredMessage } from "../components/chat/StructuredMessage";
import type { ChatBackend } from "../features/chat/backend";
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
    [failed, setFailed] = useState(""),
    [history, setHistory] = useState(false),
    [progress, setProgress] = useState(""),
    [contract, setContract] = useState<{ loading?: boolean; error?: string; data?: ContractSource } | null>(null);
  // Chats whose messages are on screen (live: loaded when first opened; mock: always).
  const [loaded, setLoaded] = useState<ReadonlySet<string>>(new Set());
  const end = useRef<HTMLDivElement>(null);
  const initialScroll = useRef(true);
  const controller = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  const composer = useRef<HTMLTextAreaElement>(null);
  const conversation = conversations.find((c) => c.id === current);
  const requestKey = useRef(crypto.randomUUID());
  async function load(attempt = 1) {
    setLoading(true);
    setError("");
    try {
      let list = await backend.list();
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
        setFailed("");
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
      setFailed("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function send(text = input, retry = false) {
    const trimmed = text.trim();
    if (!trimmed || inFlight.current || !current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setFailed("");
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
      const messages = await backend.send(current, trimmed, {
        signal: controller.current.signal,
        idempotencyKey: requestKey.current,
        onProgress: setProgress,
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
    } catch (e) {
      if ((e as Error).name !== "AbortError") {
        setError((e as Error).message);
        setFailed(text);
      }
    } finally {
      setBusy(false);
      setProgress("");
      inFlight.current = false;
    }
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
  return (
    <div className="chat-page">
      {contract && (
        <Modal title={contract.data ? `Contract code: ${contract.data.contractType} (${contract.data.origin})` : "Contract code"} onClose={() => setContract(null)}>
          {contract.loading && <Loading />}
          {contract.error && <p className="warn">{contract.error}</p>}
          {contract.data?.risk && (
            <section className={contract.data.risk.level === "low" ? "notice" : "warn"} aria-label="Vulnerability report">
              <p>
                <strong>Vulnerability score: {contract.data.risk.score}/100 ({contract.data.risk.level} risk)</strong>
                {" "}This is custom, unaudited, AI-generated code. The score is an estimate, not a safety guarantee.
              </p>
              <p>{contract.data.risk.testsPassed} of {contract.data.risk.testsTotal} automated tests passed.</p>
              {contract.data.risk.failedTests.length > 0 && (
                <>
                  <p><strong>Failed tests</strong></p>
                  <ul>
                    {contract.data.risk.failedTests.map((t) => (
                      <li key={t.name}>[{t.severity}] {t.meaning} <code>{t.name}</code></li>
                    ))}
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
        <div>
          <h1>Wallet assistant</h1>
        </div>
        <div className="header-actions">
          {account}
          <button
            className="icon-button"
            aria-label="Chat history"
            title="Chat history"
            onClick={() => setHistory(true)}
          >
            <History size={20} />
          </button>
          <button
            className="icon-button"
            aria-label="Contract code"
            title="Show the smart contract code generated in this chat"
            disabled={!current}
            onClick={() => void showContract()}
          >
            <FileCode size={20} />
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
                  </div>
                </div>
              ))
            )}
            {busy && (
              <div className="message-row assistant">
                <div className="avatar agent-avatar">
                  <EthMark />
                </div>
                <div className="message-bubble thinking">
                  <span />
                  <span />
                  <span />
                  {progress || "Preparing your response"}
                </div>
              </div>
            )}
            {error && (
              <ErrorState
                error={error}
                retry={() => {
                  setError("");
                  if (failed) void send(failed, true);
                  else void load();
                }}
              />
            )}
            <div ref={end} />
          </div>
        )}
      </div>
      <div className="composer-wrap">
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
              disabled={busy || !input.trim() || loading}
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
                  setFailed("");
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
