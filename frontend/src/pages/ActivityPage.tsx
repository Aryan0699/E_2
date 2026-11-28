import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Filter } from "lucide-react";
import { useResource } from "../hooks/useResource";
import { transactionsService, type TransactionRecord } from "../services/transactionsService";
import { statusText, reasonText } from "../features/execution/labels";
import { Badge, Empty, ErrorState, Loading, shortAddress } from "../components/common/UI";
import { navigateToTicket } from "../app/router";
import { RequireSession } from "../features/auth/RequireSession";

const TONE: Record<string, string> = {
  succeeded: "green",
  failed: "red",
  rejected: "red",
  expired: "amber",
  executing: "blue",
  approved: "blue",
  awaiting_approval: "amber",
};

/** The signed-in user's transactions (execution tickets), newest first. */
export function ActivityPage({ revision = 0 }: { revision?: number } = {}) {
  return (
    <RequireSession page="Activity">
      <Activity revision={revision} />
    </RequireSession>
  );
}

function Activity({ revision }: { revision: number }) {
  const { data, error, loading, reload } = useResource(transactionsService.list);
  const [status, setStatus] = useState("all");
  const previousRevision = useRef(revision);
  useEffect(() => {
    if (previousRevision.current === revision) return;
    previousRevision.current = revision;
    void reload();
  }, [revision, reload]);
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
    <a
      className="activity-row"
      href={`?ticket=${encodeURIComponent(t.ticketId)}`}
      title="Open the review screen"
      onClick={(event) => {
        if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        navigateToTicket(t.ticketId);
      }}
    >
      <div>
        <strong>
          {t.executedSteps}/{t.stepCount} transaction{t.stepCount === 1 ? "" : "s"} · chain {t.chainId}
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
