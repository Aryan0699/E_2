import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, ArrowUpRight, ChevronLeft, Download, FileCode2, FlaskConical, MessageSquare, Send, Trash2, X } from "lucide-react";
import { formatEther } from "viem";
import { useResource } from "../hooks/useResource";
import {
  transactionsService,
  type Portfolio,
  type PreparedRecord,
  type TransactionFlow,
  type TransactionRecord,
} from "../services/transactionsService";
import { describeStep, SimulationPreview } from "../features/execution/SimulationPreview";
import { describeRequest } from "../features/execution/transaction";
import { sessionStore } from "../features/auth/session";
import { statusText, reasonText } from "../features/execution/labels";
import { CopyButton, downloadJson, Empty, ErrorState, Loading, Modal, shortAddress } from "../components/common/UI";
import { navigateToChat, navigateToTicket } from "../app/router";
import { RequireSession } from "../features/auth/RequireSession";
import { ActivityChart, Kpis, PeriodPicker, useActivityRange, useDailyLimit, type View } from "../features/activity/ActivityChart";
import { appConfig } from "../config/env";
import type { TicketStatus } from "../features/execution/types";
import { formatToken, tokenInfo, type TokenInfo } from "../features/wallet/tokens";
import { ExecutionLog } from "../features/execution/ExecutionLog";

type Tone = "success" | "warning" | "danger" | "info";
type StatusFilter = "all" | "waiting" | "declined" | "timeout";
const STATUS_FILTERS: ReadonlyArray<{ value: StatusFilter; label: string }> = [
  { value: "all", label: "All statuses" },
  { value: "waiting", label: "Waiting" },
  { value: "declined", label: "Declined" },
  { value: "timeout", label: "Timed out" },
];

function matchesStatusFilter(ticket: TransactionRecord, filter: StatusFilter): boolean {
  switch (filter) {
    case "all": return true;
    case "waiting": return ticket.status === "awaiting_approval" || ticket.status === "approved" || ticket.status === "executing";
    case "declined": return ticket.status === "rejected";
    case "timeout": return ticket.status === "expired";
  }
}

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
const PRICE_REFRESH_MS = 10 * 60_000;

function assetLabel(asset: string): string {
  const [chain, address] = asset.split(":");
  return address ? `${shortAddress(address)} · ${chainName(Number(chain))}` : asset;
}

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
  const portfolio = useResource(transactionsService.portfolio);
  const { reload: reloadPortfolio } = portfolio;
  const [view, setView] = useState<View>("week");
  const [anchor, setAnchor] = useState(() => new Date());
  const [selected, setSelected] = useState<TransactionRecord>();
  const [showAll, setShowAll] = useState(false);
  const [dayFilter, setDayFilter] = useState<{ key: string; label: string }>();
  const [assetFilter, setAssetFilter] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  /** Sent transactions, or prepared-only (simulated, never proposed) requests. */
  const [listKind, setListKind] = useState<"transactions" | "prepared">("transactions");
  const transactions = useMemo(() => data ?? [], [data]);
  const range = useActivityRange(view, anchor, transactions, revision);
  const dailyLimit = useDailyLimit();
  const previousRevision = useRef(revision);
  useEffect(() => {
    if (previousRevision.current === revision) return;
    previousRevision.current = revision;
    void reload();
    void reloadPortfolio();
  }, [revision, reload, reloadPortfolio]);
  useEffect(() => {
    if (portfolio.loading) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void reloadPortfolio();
    }, PRICE_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [portfolio.loading, reloadPortfolio]);

  const step = (delta: number) => setAnchor((current) => {
    const d = new Date(current);
    if (view === "day") d.setDate(d.getDate() + delta);
    else if (view === "week") d.setDate(d.getDate() + 7 * delta);
    else d.setMonth(d.getMonth() + delta, 1);
    return d;
  });
  const today = new Date();
  const canNext = view === "day" ? anchor.toDateString() !== today.toDateString()
    : view === "week" ? anchor.getTime() + 7 * 86_400_000 <= today.getTime() + 86_400_000
    : anchor.getFullYear() < today.getFullYear() || anchor.getMonth() < today.getMonth();

  const localDay = (at: number) => { const d = new Date(at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  const assetOptions = new Set(["USDC", "ETH", "WETH"]);
  for (const holding of portfolio.data?.holdings ?? []) assetOptions.add(holding.symbol);
  for (const ticket of transactions) for (const asset of ticket.assets ?? []) assetOptions.add(asset);
  if (assetFilter) assetOptions.add(assetFilter);
  const rows = transactions.filter((ticket) =>
    (!dayFilter || localDay(ticket.updatedAt) === dayFilter.key) &&
    (!assetFilter || ticket.assets?.includes(assetFilter)) &&
    matchesStatusFilter(ticket, statusFilter),
  );
  const visible = showAll || dayFilter ? rows : rows.slice(0, 6);

  return (
    <div className="activity-page">
      <header className="activity-header">
        <div>
          <h1>Activity</h1>
          <p className="activity-summary">Your transactions, spending and gas over time.</p>
        </div>
        <PeriodPicker view={view} setView={(next) => { setView(next); setDayFilter(undefined); }}
          title={range.range?.title ?? "…"} onStep={(delta) => { setDayFilter(undefined); step(delta); }} canNext={canNext} />
      </header>

      {range.error ? (
        <ErrorState error={range.error} retry={() => setAnchor((d) => new Date(d))} />
      ) : range.range ? (
        <>
          <Kpis range={range.range} view={view} />
          <section className="activity-section ac-card">
            <ActivityChart range={range.range} view={view} dailyLimit={dailyLimit}
              onPick={(bucket) => { if (view !== "day") setDayFilter({ key: bucket.key, label: bucket.longLabel }); }} />
          </section>
        </>
      ) : (
        <div className="chart-placeholder" />
      )}

      <TokenAllocation portfolio={portfolio} />

      <section className="activity-section">
        {listKind === "transactions" && (
          <>
            <div className="activity-asset-filter" role="group" aria-label="Transaction asset">
              {["", ...assetOptions].map((asset) => (
                <button
                  key={asset}
                  type="button"
                  aria-pressed={assetFilter === asset}
                  onClick={() => {
                    setAssetFilter(asset);
                    setShowAll(false);
                  }}
                >
                  {asset ? assetLabel(asset) : "All"}
                </button>
              ))}
            </div>
            <div className="activity-asset-filter activity-status-filter" role="group" aria-label="Transaction status">
              {STATUS_FILTERS.map(({ value, label }) => (
                <button key={value} type="button" aria-pressed={statusFilter === value}
                  onClick={() => { setStatusFilter(value); setShowAll(false); }}>
                  {label}
                </button>
              ))}
            </div>
          </>
        )}
        <div className="section-row">
          <div className="activity-kind" role="tablist" aria-label="Show">
            <button type="button" role="tab" aria-selected={listKind === "transactions"} className={listKind === "transactions" ? "active" : ""}
              onClick={() => setListKind("transactions")}>Transactions</button>
            <button type="button" role="tab" aria-selected={listKind === "prepared"} className={listKind === "prepared" ? "active" : ""}
              onClick={() => setListKind("prepared")}>Prepared</button>
          </div>
          {listKind === "transactions" && dayFilter && (
            <span className="section-row-end">
              <small className="muted">{dayFilter.label}</small>
              <button className="text-button" onClick={() => setDayFilter(undefined)}>Clear date</button>
            </span>
          )}
        </div>
        {listKind === "prepared" ? (
          <PreparedList revision={revision} />
        ) : loading ? (
          <Loading />
        ) : error ? (
          <ErrorState error={error} retry={reload} />
        ) : rows.length === 0 ? (
          <Empty>{statusFilter !== "all" || assetFilter || dayFilter
            ? `No transactions match the selected filters.`
            : "No transactions yet. Ask the assistant in Chat to send something."}</Empty>
        ) : (
          <>
            <div className="tx-list">
              {visible.map((t) => (
                <TransactionRow key={t.ticketId} t={t} onOpen={() => setSelected(t)} />
              ))}
            </div>
            {!dayFilter && rows.length > 6 && (
              <button className="text-button show-all" onClick={() => setShowAll((value) => !value)}>
                {showAll ? "Show less" : `Show all ${rows.length}`}
              </button>
            )}
          </>
        )}
      </section>

      {selected && <TransactionDrawer t={selected} onClose={() => setSelected(undefined)}
        onDeleted={() => { setSelected(undefined); void reload(); setAnchor((d) => new Date(d)); }} />}
    </div>
  );
}

/** Prepared-only requests ("prepare 0.001 ETH to preeti"): simulated and reviewed, nothing proposed or sent. */
function PreparedList({ revision }: { revision: number }) {
  const { data, error, loading, reload } = useResource(transactionsService.prepared);
  const [open, setOpen] = useState<PreparedRecord>();
  const [showAll, setShowAll] = useState(false);
  const previousRevision = useRef(revision);
  useEffect(() => {
    if (previousRevision.current === revision) return;
    previousRevision.current = revision;
    void reload();
  }, [revision, reload]);
  const token = sessionStore.load()?.token;

  if (loading) return <Loading />;
  if (error) return <ErrorState error={error} retry={reload} />;
  const rows = data ?? [];
  if (rows.length === 0) {
    return <Empty>Nothing prepared yet. Ask the assistant to “prepare” a transaction to simulate it without sending.</Empty>;
  }
  const visible = showAll ? rows : rows.slice(0, 6);
  return (
    <>
      <div className="tx-list">
        {visible.map((p) => <PreparedRow key={p.simulationId} p={p} onOpen={() => setOpen(p)} />)}
      </div>
      {rows.length > 6 && (
        <button className="text-button show-all" onClick={() => setShowAll((value) => !value)}>
          {showAll ? "Show less" : `Show all ${rows.length}`}
        </button>
      )}
      {open && (
        <Modal title="Prepared transaction" onClose={() => setOpen(undefined)}>
          {token ? <SimulationPreview simulationId={open.simulationId} token={token} /> : <p className="notice warn">Sign in again to view this.</p>}
          <div className="modal-actions">
            <button type="button" onClick={() => { setOpen(undefined); navigateToChat(open.chatId); }}>
              <MessageSquare size={15} /> Open chat
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

function PreparedRow({ p, onOpen }: { p: PreparedRecord; onOpen: () => void }) {
  const first = p.items[0];
  const title = first
    ? describeStep(describeRequest({ stepIndex: first.position, chainId: p.chainId, from: p.walletAddress, to: first.to, value: first.value, data: first.data }, null))
    : "Prepared request";
  const more = p.items.length > 1 ? ` + ${p.items.length - 1} more` : "";
  return (
    <button className="tx-row" onClick={onOpen}>
      <span className="tx-icon prepared" aria-hidden>
        <FlaskConical size={16} />
      </span>
      <span className="tx-main">
        <strong>{title}{more}</strong>
        <small>
          {chainName(p.chainId)} · Simulation only{p.maxGasCost ? ` · gas up to ${Number(formatEther(BigInt(p.maxGasCost))).toPrecision(2)} ETH` : ""}
          {p.reasonCode ? ` · ${reasonText(p.reasonCode)}` : ""}
        </small>
      </span>
      <span className="status-dot info">Prepared</span>
      <time className="tx-time">{relativeTime(p.updatedAt)}</time>
    </button>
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
function TransactionDrawer({ t, onClose, onDeleted }: { t: TransactionRecord; onClose: () => void; onDeleted: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [downloading, setDownloading] = useState(false);
  const active = t.status === "awaiting_approval" || t.status === "approved" || t.status === "executing";

  async function download() {
    setDownloading(true);
    try {
      const [flowData, trace] = await Promise.all([
        transactionsService.flow(t.ticketId).catch(() => null),
        transactionsService.trace(t.ticketId).catch(() => []),
      ]);
      downloadJson(`transaction-${t.ticketId}.json`, { exportedAt: new Date().toISOString(), transaction: t, flow: flowData, executionLog: trace });
    } finally {
      setDownloading(false);
    }
  }

  async function remove() {
    setDeleting(true);
    setDeleteError("");
    try {
      await transactionsService.remove(t.ticketId);
      onDeleted();
    } catch (error) {
      setDeleteError((error as Error).message);
    } finally {
      setDeleting(false);
    }
  }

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
          <button className="link-row" disabled={downloading} onClick={() => void download()}>
            <Download size={16} /> {downloading ? "Preparing download…" : "Download details (JSON)"}
          </button>
          <button className="link-row danger" disabled={active} title={active ? "Decline or finish this transaction first" : undefined}
            onClick={() => { setDeleteError(""); setConfirming(true); }}>
            <Trash2 size={16} /> Delete transaction
          </button>
          <button className="link-row" onClick={() => navigateToTicket(t.ticketId)}>
            <FileCode2 size={16} /> Open review screen <ArrowUpRight size={14} />
          </button>
          {t.sessionId && (
            <button className="link-row" onClick={() => navigateToChat(t.sessionId)}>
              <MessageSquare size={16} /> Open conversation <ArrowUpRight size={14} />
            </button>
          )}
        </section>
        {confirming && (
          <Modal title="Delete this transaction?" onClose={() => { if (!deleting) setConfirming(false); }}>
            <p>This permanently deletes the transaction's steps, statuses, simulation and review records. It can't be undone.</p>
            <p><strong>It will also stop counting toward your daily and monthly spending limits.</strong> Saved contacts and names are kept, and anything already sent on chain stays on chain.</p>
            {deleteError && <p className="notice warn" role="alert">{deleteError}</p>}
            <div className="modal-actions">
              <button type="button" disabled={deleting} onClick={() => setConfirming(false)}>Cancel</button>
              <button type="button" className="danger-button" disabled={deleting} onClick={() => void remove()}>
                {deleting ? "Deleting…" : "Delete transaction"}
              </button>
            </div>
          </Modal>
        )}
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

/** A fixed colour per token, so ETH is always the same blue in the donut and legend. */
const TOKEN_COLORS: Readonly<Record<string, string>> = {
  ETH: "#627EEA", WETH: "#A78BFA", USDC: "#38BDF8", USDT: "#34D399", DAI: "#FBBF24",
  WBTC: "#F97316", LINK: "#2DD4BF", UNI: "#F472B6", AAVE: "#C084FC",
};
function tokenColor(symbol: string): string {
  const known = TOKEN_COLORS[symbol.toUpperCase()];
  if (known) return known;
  let hash = 0;
  for (const ch of symbol) hash = (hash * 31 + ch.charCodeAt(0)) % 360;
  return `hsl(${hash} 65% 60%)`;
}

/** Donut of what the wallet holds, by USD value (App 6). */
function TokenAllocation({ portfolio }: { portfolio: ReturnType<typeof useResource<Portfolio>> }) {
  const { data, error, loading, reload } = portfolio;
  const heading = <h2 className="section-label">Token allocation</h2>;
  if (!data && loading) return <section className="activity-section">{heading}<Loading /></section>;
  if (!data && error) return <section className="activity-section">{heading}<ErrorState error={error} retry={reload} /></section>;
  if (!data) return null;
  const valued = data.holdings.filter((h) => (h.usdValue ?? 0) > 0);
  const total = data.totalUsd ?? 0;
  // With prices, slices are sized by USD value. Without them, every held token still gets an equal,
  // coloured slice so the chart is never empty; the legend says the sizes are not values then.
  const priced = total > 0 && valued.length > 0;
  const partlyPriced = data.holdings.some((holding) => holding.usdValue === null && holding.balance !== "0");
  const slices = priced
    ? valued.map((h) => ({ symbol: h.symbol, share: h.usdValue! / total }))
    : data.holdings.filter((h) => BigInt(h.balance) > 0n).map((h, _i, all) => ({ symbol: h.symbol, share: 1 / all.length }));
  const r = 52;
  const c = 2 * Math.PI * r;
  let offset = 0;
  return (
    <section className="activity-section">
      {heading}
      <div className="allocation">
        <svg viewBox="0 0 140 140" className="donut" role="img" aria-label="Holdings by value">
          <circle cx="70" cy="70" r={r} fill="none" stroke="var(--surface-2)" strokeWidth="16" />
          {slices.map((slice, i) => {
            const dash = Math.max(slice.share * c - (slices.length > 1 ? 3 : 0), 0.5);
            const el = (
              <circle key={slice.symbol + i} cx="70" cy="70" r={r} fill="none" stroke={tokenColor(slice.symbol)}
                strokeWidth="16" strokeLinecap={slices.length > 1 ? "round" : "butt"} strokeDasharray={`${dash} ${c}`} strokeDashoffset={-offset * c}
                transform="rotate(-90 70 70)" />
            );
            offset += slice.share;
            return el;
          })}
          <text x="70" y="68" textAnchor="middle" className="donut-total">
            {priced ? `$${total.toLocaleString(undefined, { maximumFractionDigits: 2 })}` : `${slices.length} token${slices.length === 1 ? "" : "s"}`}
          </text>
          <text x="70" y="86" textAnchor="middle" className="donut-label">{priced ? (partlyPriced ? "priced assets" : "total") : "held"}</text>
        </svg>
        <ul className="allocation-legend">
          {data.holdings.map((h, i) => {
            return (
              <li key={h.symbol + i}>
                <span className="legend-dot" style={{ background: tokenColor(h.symbol) }} />
                <strong>{h.symbol}</strong>
                <span className="mono">{h.formatted}</span>
                <span className="muted">{h.usdValue === null ? "no price" : total > 0 ? `${Math.round((h.usdValue / total) * 100)}%` : "0%"}</span>
              </li>
            );
          })}
        </ul>
      </div>
      {!priced && slices.length > 0 && <small className="muted">Prices are unavailable, so slices show which tokens you hold, not their value.</small>}
      {priced && data.priceNote && <small className="muted">{data.priceNote}</small>}
      <small className="muted">Powered by CoinPaprika</small>
    </section>
  );
}
