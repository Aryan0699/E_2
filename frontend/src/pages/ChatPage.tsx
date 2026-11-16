import { useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  History,
  LoaderCircle,
  Plus,
  Send,
  User,
  MessageSquare,
  SquarePen,
} from "lucide-react";
import type { Conversation, Message, Proposal } from "../types";
import { chatService } from "../services/chatService";
import { useApp } from "../app/AppContext";
import { EthMark, ErrorState, Loading, Modal } from "../components/common/UI";
import { StructuredMessage } from "../components/chat/StructuredMessage";
export function ChatPage() {
  const { recipient, setRecipient, setPending, security } = useApp();
  const [conversations, setConversations] = useState<Conversation[]>([]),
    [current, setCurrent] = useState(""),
    [input, setInput] = useState(""),
    [loading, setLoading] = useState(true),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [failed, setFailed] = useState(""),
    [history, setHistory] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const initialScroll = useRef(true);
  const controller = useRef<AbortController | null>(null);
  const inFlight = useRef(false);
  const composer = useRef<HTMLTextAreaElement>(null);
  const conversation = conversations.find((c) => c.id === current);
  const requestKey = useRef(crypto.randomUUID());
  async function load() {
    setLoading(true);
    setError("");
    try {
      let list = await chatService.list();
      if (!list.length) list = [await chatService.create()];
      setConversations(list);
      setCurrent(list[0].id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }
  useEffect(() => {
    void load();
    return () => controller.current?.abort();
  }, []);
  useEffect(() => {
    const messages = conversation?.messages || [];
    let p: Proposal | null = null;
    for (const m of messages)
      for (const c of m.content)
        if (
          c.kind === "proposal" &&
          (c.proposal.status === "pending" || c.proposal.status === "reviewed")
        )
          p = c.proposal;
    setPending(p);
    if (conversation && initialScroll.current) initialScroll.current = false;
    else end.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [conversation, setPending]);
  useEffect(() => {
    if (recipient) {
      setInput(`Send 0.1 ETH to ${recipient}`);
      setRecipient("");
      composer.current?.focus();
    }
  }, [recipient, setRecipient]);
  useEffect(() => {
    const handle = (e: Event) => {
      setInput((e as CustomEvent<string>).detail);
      composer.current?.focus();
    };
    window.addEventListener("edit-proposal", handle);
    return () => window.removeEventListener("edit-proposal", handle);
  }, []);
  async function newChat() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const c = await chatService.create();
      setConversations((list) => [c, ...list]);
      setCurrent(c.id);
      setInput("");
      setFailed("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function send(text = input, retry = false) {
    if (!text.trim() || inFlight.current || !current) return;
    if (security.data?.paused) {
      setError(
        "The agent is paused. Resume in Settings before sending requests.",
      );
      return;
    }
    inFlight.current = true;
    setBusy(true);
    setError("");
    setFailed("");
    if (!retry) requestKey.current = crypto.randomUUID();
    setInput("");
    controller.current = new AbortController();
    try {
      const r = await chatService.send(
        { conversationId: current, message: text.trim() },
        {
          signal: controller.current.signal,
          idempotencyKey: requestKey.current,
        },
      );
      setConversations((list) =>
        list.map((c) =>
          c.id === current
            ? {
                ...c,
                title:
                  c.title === "New conversation" ? text.slice(0, 32) : c.title,
                messages: [...c.messages, ...r.messages],
              }
            : c,
        ),
      );
    } catch (e) {
      if ((e as Error).name !== "AbortError") {
        setError((e as Error).message);
        setFailed(text);
      }
    } finally {
      setBusy(false);
      inFlight.current = false;
    }
  }
  function updateProposal(p: Proposal) {
    setConversations((list) =>
      list.map((c) =>
        c.id === current
          ? {
              ...c,
              messages: c.messages.map((m: Message) => ({
                ...m,
                content: m.content.map((part) =>
                  part.kind === "proposal" && part.proposal.id === p.id
                    ? { kind: "proposal" as const, proposal: p }
                    : part,
                ),
              })),
            }
          : c,
      ),
    );
  }
  return (
    <div className="chat-page">
      <header className="chat-header">
        <div>
          <h1>Wallet assistant</h1>
        </div>
        <div className="header-actions">
          {security.data?.paused && <span className="badge amber">Paused</span>}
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
            retry={load}
          />
        ) : (
          <div className="messages">
            {conversation.messages.map((message) => (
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
                      onProposalUpdate={updateProposal}
                      onReply={(s) => void send(s)}
                    />
                  ))}
                </div>
              </div>
            ))}
            {busy && (
              <div className="message-row assistant">
                <div className="avatar agent-avatar">
                  <EthMark />
                </div>
                <div className="message-bubble thinking">
                  <span />
                  <span />
                  <span />
                  Preparing your response
                </div>
              </div>
            )}
            {error && (
              <ErrorState
                error={error}
                retry={() => (failed ? void send(failed, true) : void load())}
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
          <button
            className="send-button"
            disabled={
              busy || !input.trim() || loading || !!security.data?.paused
            }
            aria-label="Send message"
            type="submit"
          >
            {busy ? (
              <LoaderCircle size={21} className="spin" />
            ) : (
              <Send size={22} />
            )}
          </button>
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
                  setHistory(false);
                  setError("");
                  setFailed("");
                }}
              >
                <MessageSquare size={18} />
                <span>{c.title}</span>
                <small>{c.messages.length} messages</small>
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
