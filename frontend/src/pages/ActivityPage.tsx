import { useState } from "react";
import { ArrowUpRight, Filter } from "lucide-react";
import { useResource } from "../hooks/useResource";
import { transactionsService, type TransactionRecord } from "../services/transactionsService";
import { statusText, reasonText, swapProgress } from "../features/execution/labels";
import { Badge, Empty, ErrorState, Loading, shortAddress } from "../components/common/UI";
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
  const progress = t.status === "succeeded" && t.swapContinuation ? swapProgress(t.swapContinuation) : undefined;
  const target = t.swapContinuation?.ticketId ?? t.ticketId;
  const progressTone = progress ? {
    preparing: "blue", ready: "amber", submitted: "blue", succeeded: "green", failed: "red",
  }[progress.kind] : undefined;
  const progressLabel = progress ? {
    preparing: "Preparing swap", ready: "Swap ready", submitted: "Swap submitted",
    succeeded: "Swap confirmed", failed: "Swap needs attention",
  }[progress.kind] : undefined;
  return (
    <a className="activity-row" href={`?ticket=${encodeURIComponent(target)}`} title="Open the review screen">
      <div>
        <strong>
          {t.executedSteps}/{t.stepCount} transaction{t.stepCount === 1 ? "" : "s"} · chain {t.chainId}
        </strong>
        <span className="muted">
          {new Date(t.createdAt).toLocaleString()} · from {shortAddress(t.account.address)}
          {t.reasonCode ? ` · ${reasonText(t.reasonCode)}` : ""}
        </span>
        {progress && <span className={progress.kind === "failed" ? "warn" : "muted"}>{progress.message}</span>}
      </div>
      <Badge tone={progressTone ?? TONE[t.status] ?? "blue"}>{progressLabel ?? statusText(t.status)}</Badge>
      <ArrowUpRight size={16} />
    </a>
  );
}
