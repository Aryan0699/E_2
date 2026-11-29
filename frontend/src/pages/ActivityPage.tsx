import { navigateToTicket } from '../app/router';
import { useState } from "react";
import { ArrowUpRight, Filter } from "lucide-react";
import { useResource } from "../hooks/useResource";
import { transactionsService, type TransactionRecord } from "../services/transactionsService";
import { statusText, reasonText } from "../features/execution/labels";
import { Badge, Empty, ErrorState, Loading, shortAddress } from "../components/common/UI";
import { RequireSession } from "../features/auth/RequireSession";

const TONE: Record<string, string> = {
  succeeded: "green",
  partially_succeeded: "amber",
  failed: "red",
  rejected: "red",
  expired: "amber",
  executing: "blue",
  approved: "blue",
  awaiting_approval: "amber",
};

/** The signed-in user's transactions (execution tickets), newest first. */
export function ActivityPage() {
  return (
    <RequireSession page="Activity">
      <Activity />
    </RequireSession>
  );
}

function Activity() {
  const { data, error, loading, reload } = useResource(transactionsService.list);
  const [status, setStatus] = useState("all");
  if (loading) return <Loading />;
  if (error) return <ErrorState error={error} retry={reload} />;
  const rows = (data ?? []).filter((t) => status === "all" || t.status === status);
  const statuses = [...new Set((data ?? []).map((t) => t.status))];

  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Activity</h1>
          <p>Every transaction the assistant proposed, and what your wallet did with it.</p>
        </div>
        <button onClick={reload}>Refresh</button>
      </div>
      <div className="filter-bar">
        <Filter size={17} />
        <select aria-label="Filter by status" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="all">All statuses</option>
          {statuses.map((s) => (
            <option key={s} value={s}>
              {statusText(s)}
            </option>
          ))}
        </select>
      </div>
      {rows.length === 0 ? (
        <Empty>No transactions yet. Ask the assistant in Chat to send something.</Empty>
      ) : (
        <div className="card">
          {rows.map((t) => (
            <TransactionRow key={t.ticketId} t={t} />
          ))}
        </div>
      )}
    </>
  );
}

function TransactionRow({ t }: { t: TransactionRecord }) {
  return (
    <a className="activity-row" href={`?ticket=${encodeURIComponent(t.ticketId)}`} onClick={(event) => { if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) { event.preventDefault(); navigateToTicket(t.ticketId); } }} title="Open the review screen">
      <div>
        <strong>
          {t.executedSteps}/{t.stepCount} confirmed · {t.steps.filter((step) => step.status === "skipped").length} skipped · {t.steps.filter((step) => step.status === "submitted").length} pending · chain {t.chainId}
        </strong>
        <span className="muted">
          {new Date(t.createdAt).toLocaleString()} · from {shortAddress(t.account.address)}
          {t.reasonCode ? ` · ${reasonText(t.reasonCode)}` : ""}
        </span>
      </div>
      <Badge tone={TONE[t.status] ?? "blue"}>{statusText(t.status)}</Badge>
      <ArrowUpRight size={16} />
    </a>
  );
}
