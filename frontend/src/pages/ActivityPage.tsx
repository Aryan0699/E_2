import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, ArrowUpRight, ChevronLeft, ChevronRight, FileCode2, MessageSquare, Send, X } from "lucide-react";
import { formatEther } from "viem";
import { useResource } from "../hooks/useResource";
import {
  transactionsService,
  type MonthStats,
  type TransactionFlow,
  type TransactionRecord,
} from "../services/transactionsService";
import { statusText, reasonText } from "../features/execution/labels";
import { CopyButton, Empty, ErrorState, Loading, shortAddress } from "../components/common/UI";
import { navigateToChat, navigateToTicket } from "../app/router";
import { RequireSession } from "../features/auth/RequireSession";
import { appConfig } from "../config/env";
import type { TicketStatus } from "../features/execution/types";
import { formatToken, tokenInfo, type TokenInfo } from "../features/wallet/tokens";
import { ExecutionLog } from "../features/execution/ExecutionLog";

type Tone = "success" | "warning" | "danger" | "info";
const TONE: Partial<Record<TicketStatus, Tone>> = {
  succeeded: "success",
  failed: "danger",
  rejected: "danger",
  expired: "warning",
  awaiting_approval: "warning",
  approved: "info",
  executing: "info",
};

const chainName = (id: number) => appConfig.chains.find((chain) => chain.id === id)?.name ?? `Chain ${id}`;

/** Wei string to a short ETH figure: up to 4 decimals, trailing zeros dropped. */
export function eth(wei: string | null | undefined, digits = 4): string {
  if (wei === null || wei === undefined) return "–";
  const [whole, fraction = ""] = formatEther(BigInt(wei)).split(".");
  const trimmed = fraction.slice(0, digits).replace(/0+$/, "");
  if (!trimmed && whole === "0" && BigInt(wei) > 0n) return `<0.${"0".repeat(digits - 1)}1`;
  return trimmed ? `${whole}.${trimmed}` : whole;
}

function relativeTime(at: number) {
  const diff = Date.now() - at;
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  if (diff < 2 * 86_400_000) return "Yesterday";
  return new Date(at).toLocaleDateString([], { month: "short", day: "numeric" });
}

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
  const now = new Date();
  const [month, setMonth] = useState({ year: now.getFullYear(), month: now.getMonth() + 1 });
  const [selected, setSelected] = useState<TransactionRecord>();
  const [showAll, setShowAll] = useState(false);
  const statsLoader = useCallback(() => transactionsService.monthStats(month.year, month.month), [month]);
  const stats = useResource(statsLoader);
  const reloadStats = stats.reload;
  const previousRevision = useRef(revision);
  useEffect(() => {
    if (previousRevision.current === revision) return;
    previousRevision.current = revision;
    void reload();
    void reloadStats();
  }, [revision, reload, reloadStats]);

  const step = (delta: number) =>
    setMonth(({ year, month: m }) => {
      const date = new Date(year, m - 1 + delta, 1);
      return { year: date.getFullYear(), month: date.getMonth() + 1 };
    });

  const rows = data ?? [];
  const visible = showAll ? rows : rows.slice(0, 6);
  const monthLabel = new Date(month.year, month.month - 1, 1).toLocaleDateString([], { month: "long", year: "numeric" });

  return (
    <div className="activity-page">
      <header className="activity-header">
        <div>
          <h1>Activity</h1>
          <p className="activity-summary mono">
            {stats.data
              ? `${stats.data.total.count} transaction${stats.data.total.count === 1 ? "" : "s"} · ${eth(stats.data.total.sentWei)} ETH sent · ${eth(stats.data.total.estimatedGasWei, 5)} ETH gas`
              : stats.loading ? "Loading this month…" : " "}
          </p>
        </div>
        <div className="month-picker">
          <button className="icon-button" aria-label="Previous month" disabled={stats.loading || (stats.data ? !stats.data.hasPrev : false)} onClick={() => step(-1)}>
            <ChevronLeft size={16} />
          </button>
          <span>{monthLabel}</span>
          <button className="icon-button" aria-label="Next month" disabled={stats.loading || (stats.data ? !stats.data.hasNext : true)} onClick={() => step(1)}>
            <ChevronRight size={16} />
          </button>
        </div>
      </header>

      <section className="activity-section">
        {stats.error ? (
          <ErrorState error={stats.error} retry={stats.reload} />
        ) : stats.data ? (
          <DailyChart stats={stats.data} />
        ) : (
          <div className="chart-placeholder" />
        )}
      </section>

      <TokenAllocation />

      <section className="activity-section">
        <h2 className="section-label">Recent transactions</h2>
        {loading ? (
          <Loading />
        ) : error ? (
          <ErrorState error={error} retry={reload} />
        ) : rows.length === 0 ? (
          <Empty>No transactions yet. Ask the assistant in Chat to send something.</Empty>
        ) : (
          <>
            <div className="tx-list">
              {visible.map((t) => (
                <TransactionRow key={t.ticketId} t={t} onOpen={() => setSelected(t)} />
              ))}
            </div>
            {rows.length > 6 && (
              <button className="text-button show-all" onClick={() => setShowAll((value) => !value)}>
                {showAll ? "Show less" : `Show all ${rows.length}`}
              </button>
            )}
          </>
        )}
      </section>

      {selected && <TransactionDrawer t={selected} onClose={() => setSelected(undefined)} />}
    </div>
  );
}

type Metric = "count" | "sent" | "gas";
const METRICS: { key: Metric; label: string }[] = [
  { key: "count", label: "Transactions" },
  { key: "sent", label: "ETH sent" },
  { key: "gas", label: "Gas paid" },
];

/** One bar per day of the month. The metric switch doubles as the daily/monthly gas tracker. */
function DailyChart({ stats }: { stats: MonthStats }) {
  const [metric, setMetric] = useState<Metric>("count");
  const values = useMemo(
    () =>
      stats.days.map((day) =>
        metric === "count"
          ? day.count
          : Number(formatEther(BigInt(metric === "sent" ? day.sentWei : day.estimatedGasWei ?? "0"))),
      ),
    [stats, metric],
  );
  const max = Math.max(...values, 0);
  const today = new Date();
  const todayKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  const peak = max > 0 ? values.indexOf(max) : -1;
  const format = (value: number) => (metric === "count" ? String(value) : `${value.toFixed(metric === "gas" ? 5 : 4).replace(/\.?0+$/, "")} ETH`);
  const labels = [1, 10, 20, stats.days.length];

  return (
    <div className="daily-chart">
      <div className="chart-head">
        <div className="segmented" role="tablist" aria-label="Chart metric">
          {METRICS.map(({ key, label }) => (
            <button key={key} role="tab" aria-selected={metric === key} className={metric === key ? "active" : ""} onClick={() => setMetric(key)}>
              {label}
            </button>
          ))}
        </div>
        {peak >= 0 && (
          <small>
            Peak {format(max)} on {new Date(`${stats.days[peak].date}T00:00:00`).toLocaleDateString([], { month: "short", day: "numeric" })}
          </small>
        )}
      </div>
      <div className="bars" role="img" aria-label={`${METRICS.find((m) => m.key === metric)?.label} per day`}>
        {stats.days.map((day, index) => {
          const value = values[index];
          const height = max > 0 ? Math.max((value / max) * 100, value > 0 ? 4 : 0) : 0;
          return (
            <div
              key={day.date}
              className={`bar ${value > 0 ? "filled" : ""} ${index === peak ? "peak" : ""} ${day.date === todayKey ? "today" : ""}`}
              title={`${new Date(`${day.date}T00:00:00`).toLocaleDateString([], { month: "short", day: "numeric" })}: ${format(value)}`}
            >
              <span style={{ height: `${height}%` }} />
            </div>
          );
        })}
      </div>
      <div className="bar-axis mono">
        {labels.map((day) => <span key={day}>{day}</span>)}
      </div>
      {metric === "gas" && stats.total.estimatedGasWei === null && (
        <small className="muted">Some confirmed transactions have no recorded gas fee, so gas totals are partial.</small>
      )}
    </div>
  );
}

function TransactionRow({ t, onOpen }: { t: TransactionRecord; onOpen: () => void }) {
  const tone = TONE[t.status] ?? "info";
  return (
    <button className="tx-row" onClick={onOpen}>
      <span className="tx-icon" aria-hidden>
        <Send size={16} />
      </span>
      <span className="tx-main">
        <strong>{t.title || `${t.stepCount === 1 ? "Transaction" : `${t.stepCount} transactions`} on ${chainName(t.chainId)}`}</strong>
        <small>
          {t.title ? `${chainName(t.chainId)} · ` : ""}{t.executedSteps}/{t.stepCount} sent{t.reasonCode ? ` · ${reasonText(t.reasonCode)}` : ""}
        </small>
      </span>
      <span className={`status-dot ${tone}`}>{statusText(t.status)}</span>
      <time className="tx-time">{relativeTime(t.updatedAt)}</time>
    </button>
  );
}

/** App 8: the right-hand panel with a ticket's flow, details and links. */
function TransactionDrawer({ t, onClose }: { t: TransactionRecord; onClose: () => void }) {
  const loader = useCallback(() => transactionsService.flow(t.ticketId), [t.ticketId]);
  const flow = useResource(loader);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  const tone = TONE[t.status] ?? "info";
  const gas = flow.data?.steps.reduce<bigint | null>(
    (sum, step) => (sum === null || step.estimatedGasWei === null ? null : sum + BigInt(step.estimatedGasWei)),
    0n,
  );

  return (
    <div className="drawer-overlay" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <aside className="drawer" role="dialog" aria-modal="true" aria-label="Transaction details">
        <div className="drawer-top">
          <button className="text-button" onClick={onClose}><ChevronLeft size={16} /> Back</button>
          <button className="icon-button" aria-label="Close" onClick={onClose}><X size={18} /></button>
        </div>
        <h2>{t.title || (t.stepCount === 1 ? "Transaction" : `${t.stepCount} transactions`)}</h2>
        <p className="drawer-status">
          <span className={`status-dot ${tone}`}>{statusText(t.status)}</span>
          <span className="muted">· {new Date(t.updatedAt).toLocaleString()}</span>
        </p>

        {flow.loading ? (
          <Loading />
        ) : flow.error ? (
          <p className="muted drawer-note">{flow.error.includes("not found") || flow.error.includes("404") ? "No transaction was sent for this request yet, so there is no flow to show." : flow.error}</p>
        ) : flow.data ? (
          <>
            <section className="drawer-section">
              <h3 className="section-label">Flow</h3>
              <FlowDiagram flow={flow.data} />
            </section>
            <section className="drawer-section">
              <h3 className="section-label">Steps</h3>
              {flow.data.steps.map((step) => (
                <div className="detail-row" key={step.stepIndex}>
                  <span>Step {step.stepIndex}</span>
                  <span className="detail-value">
                    <span className="muted">{step.status}</span>
                    {step.txHash && (
                      <>
                        <span className="mono">{shortAddress(step.txHash)}</span>
                        <CopyButton value={step.txHash} label="Copy transaction hash" />
                      </>
                    )}
                  </span>
                </div>
              ))}
            </section>
          </>
        ) : null}

        <section className="drawer-section">
          <h3 className="section-label">Details</h3>
          <div className="detail-row"><span>Network</span><span className="detail-value">{chainName(t.chainId)}</span></div>
          <div className="detail-row">
            <span>From</span>
            <span className="detail-value mono">{shortAddress(t.account.address)} <CopyButton value={t.account.address} /></span>
          </div>
          <div className="detail-row"><span>Signed by</span><span className="detail-value">{t.account.type === "autopay" ? "Autopay" : "Your wallet"}</span></div>
          {gas !== undefined && <div className="detail-row"><span>Gas fee</span><span className="detail-value mono">{gas === null ? "–" : `${eth(gas.toString(), 6)} ETH`}</span></div>}
          {t.reasonCode && <div className="detail-row"><span>Reason</span><span className="detail-value">{reasonText(t.reasonCode)}</span></div>}
        </section>

        <ExecutionLog ticketId={t.ticketId} />

        <section className="drawer-section drawer-links">
          <button className="link-row" onClick={() => navigateToTicket(t.ticketId)}>
            <FileCode2 size={16} /> Open review screen <ArrowUpRight size={14} />
          </button>
          {t.sessionId && (
            <button className="link-row" onClick={() => navigateToChat(t.sessionId)}>
              <MessageSquare size={16} /> Open conversation <ArrowUpRight size={14} />
            </button>
          )}
        </section>
      </aside>
    </div>
  );
}

/** Compact flow: the sender, then each step's recipient with the amount moved. */
function FlowDiagram({ flow }: { flow: TransactionFlow }) {
  const self = flow.account.address.toLowerCase();
  const label = (address: string) => (address.toLowerCase() === self ? "You" : shortAddress(address));
  const tokens = useTokenInfo(flow);
  const amount = (edge: TransactionFlow["steps"][number]["edges"][number]) => {
    if (edge.kind === "token_transfer") {
      const info = edge.tokenAddress ? tokens[edge.tokenAddress.toLowerCase()] : undefined;
      if (edge.amount === null) return info?.symbol ?? "token";
      return info ? `${formatToken(edge.amount, info.decimals)} ${info.symbol}` : `${edge.amount} units`;
    }
    if (edge.amount && edge.amount !== "0") return `${eth(edge.amount)} ETH`;
    return edge.kind === "contract_call" ? "contract call" : "0 ETH";
  };
  return (
    <ol className="flow">
      {flow.steps.flatMap((step) =>
        step.edges.map((edge, index) => (
          <li key={`${step.stepIndex}-${index}`} className={`flow-edge ${step.status}`}>
            <span className="flow-node">{label(edge.from)}</span>
            <span className="flow-arrow">
              <span className="flow-amount mono">{amount(edge)}</span>
              <ArrowRight size={14} />
            </span>
            <span className="flow-node">{label(edge.to)}</span>
          </li>
        )),
      )}
    </ol>
  );
}

/** Symbol and decimals for every token the flow moves, read from the chain. */
function useTokenInfo(flow: TransactionFlow) {
  const [tokens, setTokens] = useState<Record<string, TokenInfo>>({});
  const addresses = useMemo(
    () => [...new Set(flow.steps.flatMap((step) => step.edges.flatMap((edge) => (edge.tokenAddress ? [edge.tokenAddress.toLowerCase()] : []))))],
    [flow],
  );
  useEffect(() => {
    let cancelled = false;
    void Promise.all(addresses.map(async (address) => [address, await tokenInfo(flow.chainId, address)] as const)).then((pairs) => {
      if (cancelled) return;
      setTokens(Object.fromEntries(pairs.flatMap(([address, info]) => (info ? [[address, info]] : []))));
    });
    return () => { cancelled = true; };
  }, [addresses, flow.chainId]);
  return tokens;
}

const SLICE_COLORS = ["var(--primary)", "var(--status-success)", "var(--status-warning)", "var(--secondary)", "var(--text-muted)"];

/** Donut of what the wallet holds, by USD value (App 6). */
function TokenAllocation() {
  const { data, error, loading, reload } = useResource(transactionsService.portfolio);
  const heading = <h2 className="section-label">Token allocation</h2>;
  if (loading) return <section className="activity-section">{heading}<Loading /></section>;
  if (error) return <section className="activity-section">{heading}<ErrorState error={error} retry={reload} /></section>;
  if (!data) return null;
  const valued = data.holdings.filter((h) => (h.usdValue ?? 0) > 0);
  const total = data.totalUsd ?? 0;
  const r = 52;
  const c = 2 * Math.PI * r;
  let offset = 0;
  return (
    <section className="activity-section">
      {heading}
      <div className="allocation">
        <svg viewBox="0 0 140 140" className="donut" role="img" aria-label="Holdings by value">
          <circle cx="70" cy="70" r={r} fill="none" stroke="var(--surface-2)" strokeWidth="16" />
          {total > 0 && valued.map((h, i) => {
            const share = h.usdValue! / total;
            const dash = Math.max(share * c - 3, 0.5);
            const el = (
              <circle key={h.symbol + i} cx="70" cy="70" r={r} fill="none" stroke={SLICE_COLORS[i % SLICE_COLORS.length]}
                strokeWidth="16" strokeLinecap="round" strokeDasharray={`${dash} ${c}`} strokeDashoffset={-offset * c}
                transform="rotate(-90 70 70)" />
            );
            offset += share;
            return el;
          })}
          <text x="70" y="68" textAnchor="middle" className="donut-total">
            {data.totalUsd === null ? "–" : `$${total.toLocaleString(undefined, { maximumFractionDigits: 2 })}`}
          </text>
          <text x="70" y="86" textAnchor="middle" className="donut-label">total</text>
        </svg>
        <ul className="allocation-legend">
          {data.holdings.map((h, i) => {
            const slot = valued.indexOf(h);
            return (
              <li key={h.symbol + i}>
                <span className="legend-dot" style={{ background: slot >= 0 ? SLICE_COLORS[slot % SLICE_COLORS.length] : "var(--border)" }} />
                <strong>{h.symbol}</strong>
                <span className="mono">{h.formatted}</span>
                <span className="muted">{h.usdValue === null ? "no price" : total > 0 ? `${Math.round((h.usdValue / total) * 100)}%` : "0%"}</span>
              </li>
            );
          })}
        </ul>
      </div>
      {data.priceNote && <small className="muted">{data.priceNote}</small>}
    </section>
  );
}
