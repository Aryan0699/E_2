import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { formatEther } from "viem";
import { transactionsService, type MonthStats, type TransactionRecord } from "../../services/transactionsService";
import { policyService } from "../../services/policyService";
import { sessionStore } from "../auth/session";

export type View = "day" | "week" | "month";
export type Metric = "count" | "sent" | "gas";

/** One bar: a day (week/month views) or an hour (day view). Amounts in ETH. */
export interface Bucket {
  readonly key: string;
  readonly label: string;
  readonly longLabel: string;
  readonly count: number;
  readonly sent: number | null;
  readonly gas: number | null;
}

interface Range { readonly current: Bucket[]; readonly previous: Bucket[]; readonly title: string }

const DAY = 86_400_000;
const pad = (n: number) => String(n).padStart(2, "0");
const dateKey = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const toEth = (wei: string | null) => (wei === null ? null : Number(formatEther(BigInt(wei))));

/** Monday of the week that contains `date`, at local midnight. */
function weekStart(date: Date) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d;
}

/** The days of [from, to) as buckets, read from the month stats that cover them. */
function dayBuckets(from: Date, days: number, stats: Map<string, MonthStats>, short: "weekday" | "date"): Bucket[] {
  return Array.from({ length: days }, (_, i) => {
    const d = new Date(from.getFullYear(), from.getMonth(), from.getDate() + i);
    const stat = stats.get(`${d.getFullYear()}-${d.getMonth() + 1}`)?.days.find((day) => day.date === dateKey(d));
    return {
      key: dateKey(d),
      label: short === "weekday" ? d.toLocaleDateString([], { weekday: "short" }) : String(d.getDate()),
      longLabel: d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }),
      count: stat?.count ?? 0,
      sent: stat ? toEth(stat.sentWei) : 0,
      gas: stat ? toEth(stat.estimatedGasWei) : 0,
    };
  });
}

/** Day view: confirmed steps per hour from the transaction list (counts only; amounts need an hourly route). */
function hourBuckets(day: Date, transactions: readonly TransactionRecord[]): Bucket[] {
  const start = new Date(day.getFullYear(), day.getMonth(), day.getDate()).getTime();
  const counts = new Array<number>(24).fill(0);
  for (const t of transactions) {
    for (const step of t.steps) {
      if (step.status !== "confirmed" || step.updatedAt < start || step.updatedAt >= start + DAY) continue;
      counts[new Date(step.updatedAt).getHours()]! += 1;
    }
  }
  return counts.map((count, hour) => ({
    key: String(hour), label: `${pad(hour)}`, longLabel: `${pad(hour)}:00–${pad(hour)}:59`,
    count, sent: null, gas: null,
  }));
}

function monthsCovering(from: Date, days: number) {
  const keys = new Set<string>();
  for (let i = 0; i < days; i++) {
    const d = new Date(from.getFullYear(), from.getMonth(), from.getDate() + i);
    keys.add(`${d.getFullYear()}-${d.getMonth() + 1}`);
  }
  return [...keys];
}

/** Loads the selected period and the one before it, reusing month stats already fetched. */
export function useActivityRange(view: View, anchor: Date, transactions: readonly TransactionRecord[], revision: number) {
  const cache = useRef(new Map<string, MonthStats>());
  const [range, setRange] = useState<Range>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  useEffect(() => { cache.current.clear(); }, [revision]);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      setLoading(true);
      setError("");
      try {
        if (view === "day") {
          const yesterday = new Date(anchor.getTime() - DAY);
          const title = anchor.toLocaleDateString([], { weekday: "long", month: "short", day: "numeric" });
          if (!cancelled) setRange({ current: hourBuckets(anchor, transactions), previous: hourBuckets(yesterday, transactions), title });
          return;
        }
        let from: Date, days: number, prevFrom: Date, prevDays: number, title: string;
        if (view === "week") {
          from = weekStart(anchor); days = 7;
          prevFrom = new Date(from.getTime() - 7 * DAY); prevDays = 7;
          const end = new Date(from.getFullYear(), from.getMonth(), from.getDate() + 6);
          title = `${from.toLocaleDateString([], { month: "short", day: "numeric" })} – ${end.toLocaleDateString([], { month: "short", day: "numeric" })}`;
        } else {
          from = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
          days = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0).getDate();
          prevFrom = new Date(anchor.getFullYear(), anchor.getMonth() - 1, 1);
          prevDays = new Date(anchor.getFullYear(), anchor.getMonth(), 0).getDate();
          title = from.toLocaleDateString([], { month: "long", year: "numeric" });
        }
        const needed = [...new Set([...monthsCovering(from, days), ...monthsCovering(prevFrom, prevDays)])]
          .filter((key) => !cache.current.has(key));
        await Promise.all(needed.map(async (key) => {
          const [year, month] = key.split("-").map(Number) as [number, number];
          cache.current.set(key, await transactionsService.monthStats(year, month));
        }));
        if (cancelled) return;
        const short = view === "week" ? "weekday" : "date";
        setRange({ current: dayBuckets(from, days, cache.current, short), previous: dayBuckets(prevFrom, prevDays, cache.current, short), title });
      } catch (caught) {
        if (!cancelled) setError((caught as Error).message);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    void load();
    return () => { cancelled = true; };
  }, [view, anchor, transactions, revision]);

  return { range, error, loading };
}

/** Today's native daily limit on the signed-in network, in ETH; null when none is set. */
export function useDailyLimit() {
  const [limit, setLimit] = useState<number | null>(null);
  useEffect(() => {
    const chainId = sessionStore.load()?.chainId;
    void policyService.get().then((policy) => {
      const own = policy?.dailySpendingLimits.find((item) => item.chainId === chainId && item.asset === "native");
      setLimit(own ? Number(formatEther(BigInt(own.amount))) : null);
    }).catch(() => setLimit(null));
  }, []);
  return limit;
}

const valueOf = (bucket: Bucket | undefined, metric: Metric) =>
  !bucket ? 0 : metric === "count" ? bucket.count : (metric === "sent" ? bucket.sent : bucket.gas) ?? 0;
const sum = (buckets: readonly Bucket[], metric: Metric) => buckets.reduce((total, b) => total + valueOf(b, metric), 0);

export function formatMetric(value: number, metric: Metric) {
  if (metric === "count") return String(value);
  const digits = metric === "gas" ? 5 : 4;
  return `${value.toFixed(digits).replace(/\.?0+$/, "") || "0"} ETH`;
}

/** Percentage change against the previous period; null when there is nothing to compare. */
export function change(current: number, previous: number): number | null {
  if (previous === 0) return current === 0 ? 0 : null;
  return ((current - previous) / previous) * 100;
}

export function Kpis({ range, view }: { range: Range; view: View }) {
  const label = view === "day" ? "yesterday" : view === "week" ? "last week" : "last month";
  const amounts = view !== "day";
  const peak = range.current.reduce((best, b) => (b.count > best.count ? b : best), range.current[0]!);
  const tiles = [
    { title: "Sent", value: amounts ? formatMetric(sum(range.current, "sent"), "sent") : "—", delta: amounts ? change(sum(range.current, "sent"), sum(range.previous, "sent")) : null },
    { title: "Gas paid", value: amounts ? formatMetric(sum(range.current, "gas"), "gas") : "—", delta: amounts ? change(sum(range.current, "gas"), sum(range.previous, "gas")) : null, gold: true },
    { title: "Transactions", value: String(sum(range.current, "count")), delta: change(sum(range.current, "count"), sum(range.previous, "count")) },
    { title: view === "day" ? "Busiest hour" : "Busiest day", value: peak && peak.count > 0 ? peak.longLabel : "—", sub: peak && peak.count > 0 ? `${peak.count} transaction${peak.count === 1 ? "" : "s"}` : "No activity" },
  ];
  return (
    <div className="kpi-grid">
      {tiles.map((tile) => (
        <div className="kpi" key={tile.title}>
          <span className="kpi-title">{tile.title}</span>
          <strong className={`kpi-value ${tile.gold ? "gold" : ""}`}>{tile.value}</strong>
          <span className="kpi-sub">
            {"sub" in tile ? tile.sub
              : tile.delta === null || tile.delta === undefined ? (amounts || tile.title === "Transactions" ? `No ${label} data` : "Needs hourly data")
              : <span className={tile.delta >= 0 ? "up" : "down"}>{tile.delta >= 0 ? "▲" : "▼"} {Math.abs(tile.delta).toFixed(0)}% vs {label}</span>}
          </span>
        </div>
      ))}
    </div>
  );
}

const METRICS: { key: Metric; label: string }[] = [
  { key: "count", label: "Transactions" },
  { key: "sent", label: "ETH sent" },
  { key: "gas", label: "Gas paid" },
];

/**
 * Bars for the selected period with a line for the same values and a dotted line for the previous
 * period. Hovering (or focusing) a bar shows its details; the daily limit is drawn for ETH sent.
 */
export function ActivityChart({ range, view, dailyLimit, onPick }: {
  range: Range; view: View; dailyLimit: number | null; onPick?: (bucket: Bucket) => void;
}) {
  const [metric, setMetric] = useState<Metric>("count");
  const amountsAvailable = view !== "day";
  const shown: Metric = amountsAvailable ? metric : "count";
  const [hover, setHover] = useState<number>();
  const values = range.current.map((b) => valueOf(b, shown));
  const previous = range.current.map((_, i) => valueOf(range.previous[i], shown));
  const limit = shown === "sent" && view !== "day" ? dailyLimit : null;
  // The scale is this period's own maximum, so the busiest bar reaches the top. The previous period
  // is clipped to it, and the limit line is drawn only when it falls inside the scale.
  const periodMax = Math.max(...values);
  const max = periodMax > 0 ? periodMax : shown === "count" ? 1 : 0.0001;
  const limitInside = limit !== null && limit <= max;
  const n = values.length;
  const x = (i: number) => ((i + 0.5) / n) * 100;
  const y = (v: number) => 100 - (Math.min(v, max) / max) * 92;
  const line = useCallback((series: number[]) => series.map((v, i) => `${i ? "L" : "M"} ${x(i)} ${y(v)}`).join(" "), [n, max]); // eslint-disable-line react-hooks/exhaustive-deps
  const peak = values.indexOf(Math.max(...values));
  const labelEvery = n > 24 ? 5 : n > 12 ? 3 : 1;
  const prevLabel = view === "day" ? "yesterday" : view === "week" ? "last week" : "last month";
  const hovered = hover === undefined ? undefined : range.current[hover];
  const tip = useMemo(() => hovered && {
    left: Math.min(Math.max(x(hover!), 12), 88),
    rows: [
      ["Transactions", String(hovered.count)],
      ...(hovered.sent !== null ? [["ETH sent", formatMetric(hovered.sent, "sent")]] : []),
      ...(hovered.gas !== null ? [["Gas paid", formatMetric(hovered.gas, "gas")]] : []),
      [`vs ${prevLabel}`, formatMetric(previous[hover!] ?? 0, shown)],
    ],
  }, [hovered, hover, previous, shown, prevLabel]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="ac">
      <div className="ac-head">
        <div className="segmented" role="tablist" aria-label="Chart metric">
          {METRICS.map(({ key, label }) => (
            <button key={key} role="tab" aria-selected={shown === key} className={shown === key ? "active" : ""}
              disabled={!amountsAvailable && key !== "count"} title={!amountsAvailable && key !== "count" ? "Hourly amounts need an hourly stats route" : undefined}
              onClick={() => setMetric(key)}>{label}</button>
          ))}
        </div>
        <div className="ac-legend">
          <span><i className="lg-bar" /> {view === "day" ? "today" : "this period"}</span>
          <span><i className="lg-dot" /> {prevLabel}</span>
          {limit !== null && <span><i className="lg-limit" /> daily limit</span>}
        </div>
      </div>

      <div className="ac-plot" onMouseLeave={() => setHover(undefined)}>
        {tip && (
          <div className="ac-tip" style={{ left: `${tip.left}%` }} role="status">
            <strong>{hovered!.longLabel}</strong>
            {tip.rows.map(([k, v]) => <span key={k}><em>{k}</em>{v}</span>)}
          </div>
        )}
        <svg className="ac-lines" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden>
          {limitInside && <line x1="0" x2="100" y1={y(limit!)} y2={y(limit!)} className="ac-limit" />}
          <path d={line(previous)} className="ac-prev" />
          <path d={line(values)} className="ac-line" />
        </svg>
        {limitInside && <span className="ac-limit-label" style={{ top: `${y(limit!)}%` }}>limit {formatMetric(limit!, "sent")}</span>}
        {periodMax > 0 && <span className="ac-max-label">max {formatMetric(periodMax, shown)}</span>}
        {limit !== null && !limitInside && <span className="ac-limit-note">daily limit {formatMetric(limit, "sent")} · not reached</span>}
        <div className="ac-bars">
          {range.current.map((bucket, i) => {
            const v = values[i]!;
            return (
              <button key={bucket.key} type="button"
                className={`ac-bar ${i === hover ? "hover" : ""} ${i === peak && v > 0 ? "peak" : ""} ${limit !== null && v > limit ? "over" : ""}`}
                aria-label={`${bucket.longLabel}: ${formatMetric(v, shown)}`}
                onMouseEnter={() => setHover(i)} onFocus={() => setHover(i)} onBlur={() => setHover(undefined)}
                onClick={() => onPick?.(bucket)}>
                <span style={{ height: `${v > 0 ? Math.max((Math.min(v, max) / max) * 92, 3) : 0}%` }}>
                  {bucket.gas !== null && bucket.gas > 0 && shown !== "gas" && <i className="ac-gas-cap" />}
                </span>
              </button>
            );
          })}
        </div>
      </div>
      <div className="ac-axis">
        {range.current.map((bucket, i) => <span key={bucket.key}>{i % labelEvery === 0 || i === n - 1 ? bucket.label : ""}</span>)}
      </div>
      {!amountsAvailable && <small className="muted">Day view shows how many transactions confirmed each hour. Hourly ETH and gas amounts need an hourly stats route.</small>}
    </div>
  );
}

export function PeriodPicker({ view, setView, title, onStep, canNext }: {
  view: View; setView: (view: View) => void; title: string; onStep: (delta: number) => void; canNext: boolean;
}) {
  return (
    <div className="period-picker">
      <div className="segmented" role="tablist" aria-label="Period">
        {(["day", "week", "month"] as const).map((v) => (
          <button key={v} role="tab" aria-selected={view === v} className={view === v ? "active" : ""} onClick={() => setView(v)}>
            {v === "day" ? "Day" : v === "week" ? "Week" : "Month"}
          </button>
        ))}
      </div>
      <div className="month-picker">
        <button className="icon-button" aria-label="Previous period" onClick={() => onStep(-1)}><ChevronLeft size={16} /></button>
        <span>{title}</span>
        <button className="icon-button" aria-label="Next period" disabled={!canNext} onClick={() => onStep(1)}><ChevronRight size={16} /></button>
      </div>
    </div>
  );
}
