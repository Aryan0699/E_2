import { useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  LoaderCircle,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import type { MessageContent, Proposal } from "../../types";
import { TransactionProposal } from "../transactions/TransactionProposal";
import { permissionsService } from "../../services/permissionsService";
import { useApp } from "../../app/AppContext";
import { ErrorState } from "../common/UI";
export function StructuredMessage({
  content,
  onProposalUpdate,
  onReply,
}: {
  content: MessageContent;
  onProposalUpdate: (p: Proposal) => void;
  onReply: (s: string) => void;
}) {
  switch (content.kind) {
    case "text":
      return <div className="message-bubble">{content.text}</div>;
    case "proposal":
      return (
        <TransactionProposal
          proposal={content.proposal}
          onUpdate={onProposalUpdate}
        />
      );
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
    case "permission":
      return (
        <PermissionRequest
          permission={content.permission}
          reason={content.reason}
        />
      );
  }
}
function PermissionRequest({
  permission,
  reason,
}: {
  permission: string;
  reason: string;
}) {
  const { permissions } = useApp();
  const [state, setState] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function update(value: "task" | "deny") {
    setBusy(true);
    setError("");
    try {
      const saved = await permissionsService.update("external-rpc", value);
      permissions.setData((list) =>
        (list || []).map((p) => (p.id === saved.id ? saved : p)),
      );
      setState(value === "task" ? "Allowed for this task" : "Request denied");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="card permission-request">
      <div className="card-title">
        <ShieldCheck size={21} />
        <h3>{permission}</h3>
      </div>
      <p>{reason}</p>
      {state ? (
        <p className="success-text">{state}</p>
      ) : (
        <div className="button-row">
          <button
            className="primary"
            disabled={busy}
            onClick={() => update("task")}
          >
            {busy ? (
              <LoaderCircle className="spin" size={16} />
            ) : (
              "Allow for this task"
            )}
          </button>
          <button disabled={busy} onClick={() => update("deny")}>
            Deny
          </button>
        </div>
      )}
      {error && <ErrorState error={error} />}
    </div>
  );
}
