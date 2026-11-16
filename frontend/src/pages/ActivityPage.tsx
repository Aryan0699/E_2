import { useState } from "react";
import { ArrowUpRight, CheckCircle2, Clock, Filter } from "lucide-react";
import { useResource } from "../hooks/useResource";
import { activityService } from "../services/activityService";
import type { Activity } from "../types";
import {
  Badge,
  Empty,
  ErrorState,
  Loading,
  Modal,
  CopyButton,
} from "../components/common/UI";
export function ActivityPage() {
  const { data, error, loading, reload } = useResource(activityService.list);
  const [status, setStatus] = useState("All statuses"),
    [type, setType] = useState("All activity"),
    [detail, setDetail] = useState<Activity | null>(null);
  if (loading) return <Loading />;
  if (error) return <ErrorState error={error} retry={reload} />;
  const rows = (data || []).filter(
    (a) =>
      (status === "All statuses" || a.status === status) &&
      (type === "All activity" || a.category === type),
  );
  return (
    <>
      <div className="page-heading">
        <div>
          <h1>Activity</h1>
          <p>A clear view of every action.</p>
        </div>
        <button onClick={reload}>Refresh</button>
      </div>
      <div className="filter-bar">
        <Filter size={17} />
        <select
          aria-label="Filter by status"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          {["All statuses", "Pending", "Confirmed", "Failed"].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <select
          aria-label="Filter by activity type"
          value={type}
          onChange={(e) => setType(e.target.value)}
        >
          <option>All activity</option>
          <option value="transaction">Transactions</option>
          <option value="agent">Agent operations</option>
        </select>
      </div>
      {type !== "agent" && (
        <section className="card activity-section">
          <h2>Transactions</h2>
          {rows
            .filter((a) => a.category === "transaction")
            .map((a) => (
              <button
                className="activity-row"
                key={a.id}
                onClick={() => setDetail(a)}
              >
                <span className="icon-tile">
                  <ArrowUpRight size={21} />
                </span>
                <span className="activity-summary">
                  <strong>{a.type}</strong>
                  <small>
                    To {a.recipient} · {a.network}
                  </small>
                  <small>{new Date(a.timestamp).toLocaleString()}</small>
                </span>
                <span className="activity-meta">
                  <strong>{a.amount}</strong>
                  <Badge
                    tone={
                      a.status === "Confirmed"
                        ? "green"
                        : a.status === "Failed"
                          ? "red"
                          : "blue"
                    }
                  >
                    {a.status}
                  </Badge>
                </span>
                <ChevronArrow />
              </button>
            ))}
          {!rows.some((a) => a.category === "transaction") && (
            <Empty>No transactions match your filters.</Empty>
          )}
        </section>
      )}
      {type !== "transaction" && (
        <section className="card activity-section">
          <h2>Agent timeline</h2>
          <div className="timeline">
            {rows
              .filter((a) => a.category === "agent")
              .map((a) => (
                <button
                  className="timeline-row"
                  key={a.id}
                  onClick={() => setDetail(a)}
                >
                  <span className="timeline-dot">
                    <CheckCircle2 size={17} />
                  </span>
                  <span>
                    <strong>{a.type}</strong>
                    <small>{a.details}</small>
                  </span>
                  <time>
                    {new Date(a.timestamp).toLocaleTimeString([], {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </time>
                </button>
              ))}
          </div>
          {!rows.some((a) => a.category === "agent") && (
            <Empty>No agent operations match your filters.</Empty>
          )}
        </section>
      )}
      {detail && (
        <Modal title="Activity details" onClose={() => setDetail(null)}>
          <Badge tone={detail.status === "Confirmed" ? "green" : "blue"}>
            {detail.status}
          </Badge>
          <h3>{detail.type}</h3>
          <p>{detail.details}</p>
          <dl className="detail-list">
            <dt>Network</dt>
            <dd>{detail.network}</dd>
            <dt>Timestamp</dt>
            <dd>{new Date(detail.timestamp).toLocaleString()}</dd>
            {detail.recipient && (
              <>
                <dt>Recipient</dt>
                <dd>{detail.recipient}</dd>
              </>
            )}
            {detail.hash && (
              <>
                <dt>Transaction hash</dt>
                <dd className="break-all">
                  <code>{detail.hash}</code>
                  <CopyButton value={detail.hash} />
                </dd>
              </>
            )}
          </dl>
        </Modal>
      )}
    </>
  );
}
function ChevronArrow() {
  return <Clock size={16} className="muted" />;
}
