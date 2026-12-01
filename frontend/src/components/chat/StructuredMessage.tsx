import { AlertCircle, AlertTriangle, CheckCircle2, XCircle } from "lucide-react";
import type { MessageContent } from "../../types";

export function StructuredMessage({ content, onReply }: { content: MessageContent; onReply: (s: string) => void }) {
  switch (content.kind) {
    case "text":
      return <div className="message-bubble">{content.text}</div>;
    case "warning":
      return (
        <div className="message-bubble warning">
          <AlertTriangle size={21} />
          <div>
            <strong>Security notice</strong>
            <p>{content.text}</p>
          </div>
        </div>
      );
    case "error":
      return (
        <div className="message-bubble error">
          <AlertCircle size={18} />
          <div>
            <strong>Couldn't finish this request</strong>
            <p>{content.text}</p>
          </div>
        </div>
      );
    case "tool":
      return (
        <div className="tool-status">
          <CheckCircle2 size={16} />
          {content.name}
          <span>{content.status}</span>
        </div>
      );
    case "clarification":
      return (
        <div className="message-bubble">
          <strong>A little more detail</strong>
          <p>{content.text}</p>
          <div className="suggestions">
            {content.options.map((o) => (
              <button key={o} onClick={() => onReply(o)}>
                {o}
              </button>
            ))}
          </div>
        </div>
      );
    case "result":
      return (
        <div className="message-bubble">
          {content.success ? <CheckCircle2 /> : <XCircle />}
          <p>{content.text}</p>
          {content.hash && <code>{content.hash}</code>}
        </div>
      );
  }
}
