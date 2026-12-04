import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import type { TraceEvent } from "./backend";

type Status = TraceEvent["status"];
interface Row { key: string; label: string; status: Status; event: TraceEvent; startedAt: number }
interface Section { key: string; title: string; header?: Row; rows: Row[]; status: Status; at: number }

/** One section per component, so every hand-off (what each model saw and decided) is visible on its own. */
const SECTION_OF: Record<string, { key: string; title: string }> = {
  attachment: { key: "firewall", title: "Input firewall" },
  firewall: { key: "firewall", title: "Input firewall" },
  firewall_stage: { key: "firewall", title: "Input firewall" },
  external_firewall: { key: "firewall", title: "Input firewall" },
  planner: { key: "planner", title: "Planner" },
  workflow: { key: "planner", title: "Planner" },
  model: { key: "agent", title: "Builder agent" },
  tool: { key: "agent", title: "Builder agent" },
  simulation: { key: "simulator", title: "Simulator execution" },
  orchestrator: { key: "checks", title: "Transaction and policy checks" },
  orchestrator_stage: { key: "checks", title: "Transaction and policy checks" },
  integrity: { key: "checks", title: "Transaction and policy checks" },
  review: { key: "review", title: "Intent reviewer" },
  authorization: { key: "transaction", title: "Transaction" },
  ticket: { key: "transaction", title: "Transaction" },
  execution: { key: "transaction", title: "Transaction" },
};

/** "resolve called" → "resolve completed": both are one step. */
const stepName = (label: string) => label.replace(/\s+(called|completed|failed|finished|started)$/i, "").toLowerCase();

function statusWithFirewallFlags(event: TraceEvent): Status {
  if (event.status !== "success" || !["firewall", "firewall_stage"].includes(event.kind) || !event.output) return event.status;
  if (event.kind === "firewall") {
    const flags = /(?:^|; )flags: ([^;]*)/.exec(event.output)?.[1];
    return flags && flags !== "none" ? "warning" : event.status;
  }
  try {
    const summary = JSON.parse(event.output) as Record<string, unknown>;
    if (summary.verdict === "BLOCK" || summary.stop === true) return "failed";
    if (summary.verdict === "SUSPICIOUS" || (Array.isArray(summary.flags) && summary.flags.length > 0)) return "warning";
  } catch { /* Older trace details may be plain text. */ }
  const flags = /(?:^|; )flags: ([^;]*)/.exec(event.output)?.[1];
  if (flags && flags !== "none") return "warning";
  return event.status;
}

/** Also reads older saved traces whose stage flags were stored with a success status. */
export function firewallFlagStatus(events: readonly TraceEvent[]): "warning" | "failed" | null {
  let status: "warning" | "failed" | null = null;
  for (const event of events) {
    if (!["firewall", "firewall_stage", "attachment", "external_firewall"].includes(event.kind)) continue;
    const current = statusWithFirewallFlags(event);
    if (current === "failed") return "failed";
    if (current === "warning") status = "warning";
  }
  return status;
}

/** A "running" event and the later event that finishes it become one row with the final status. */
function mergeRows(events: TraceEvent[]): Row[] {
  const rows: Row[] = [];
  const open = new Map<string, Row>();
  for (const event of events) {
    const status = statusWithFirewallFlags(event);
    const name = `${event.kind}:${stepName(event.label)}`;
    const running = open.get(name);
    // A step reported again while still running (e.g. "awaiting signature" on every poll) stays one row.
    if (running && status === "running") {
      running.event = { ...event, input: event.input ?? running.event.input };
      continue;
    }
    // The same finished step logged twice in a row is shown once.
    const previous = rows.at(-1);
    if (previous && previous.status === status && `${previous.event.kind}:${stepName(previous.label)}` === name) {
      previous.event = { ...event, input: event.input ?? previous.event.input };
      continue;
    }
    if (running && status !== "running") {
      running.status = status;
      running.label = event.label;
      running.event = { ...event, input: event.input ?? running.event.input };
      open.delete(name);
      continue;
    }
    const row: Row = { key: String(event.id), label: event.label, status, event, startedAt: event.createdAt };
    rows.push(row);
    if (status === "running") open.set(name, row);
  }
  return rows;
}

function sectionStatus(rows: Row[]): Status {
  if (rows.some((r) => r.status === "failed")) return "failed";
  if (rows.some((r) => r.status === "running")) return "running";
  if (rows.some((r) => r.status === "warning")) return "warning";
  return "success";
}

function buildSections(events: TraceEvent[]): Section[] {
  const sections: Section[] = [];
  const byKey = new Map<string, Section>();
  for (const row of mergeRows(events)) {
    if (["attachment", "firewall", "firewall_stage", "external_firewall"].includes(row.event.kind)) {
      sections.push({ key: row.key, title: row.event.kind === "firewall" ? "Input firewall" : row.label,
        rows: [], header: row, status: row.status, at: row.startedAt });
      continue;
    }
    const group = SECTION_OF[row.event.kind];
    if (!group) {
      sections.push({ key: row.key, title: row.label, rows: [], header: row, status: row.status, at: row.startedAt });
      continue;
    }
    let section = byKey.get(group.key);
    if (!section) {
      section = { key: group.key, title: group.title, rows: [], status: "running", at: row.startedAt };
      byKey.set(group.key, section);
      sections.push(section);
    }
    section.rows.push(row);
  }
  for (const section of sections) {
    section.status = sectionStatus(section.header ? [section.header, ...section.rows] : section.rows);
  }
  return sections;
}

const icon = (status: Status, firewall = false) => (firewall && (status === "warning" || status === "failed")
  ? "" : status === "running" ? "●" : status === "failed" ? "✕" : status === "warning" ? "!" : "✓");
const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

/**
 * Execution steps as collapsible sections in a fixed-height scrolling box. Finished sections close
 * themselves; running or failed ones stay open. A section the user toggles keeps that choice.
 */
export function TraceTimeline({ events, live }: { events: TraceEvent[]; live?: boolean }) {
  const sections = useMemo(() => buildSections(events), [events]);
  const [choice, setChoice] = useState<Record<string, boolean>>({});
  const [detail, setDetail] = useState<string>();
  const box = useRef<HTMLDivElement>(null);
  // While live, keep the newest step in view.
  useEffect(() => {
    if (live && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [live, events.length]);

  return (
    <div className="trace-box" ref={box} aria-live={live ? "polite" : undefined}>
      <ol className="trace-sections">
        {sections.map((section) => {
          const grouped = section.rows.length > 0;
          const open = choice[section.key] ?? (section.status === "running" || section.status === "failed" || (section.key === "firewall" && section.status === "warning"));
          const isFirewall = !!section.header && ["attachment", "firewall", "firewall_stage", "external_firewall"].includes(section.header.event.kind);
          const firewallFlag = isFirewall && (section.status === "warning" || section.status === "failed");
          const head = section.header ?? section.rows[0];
          return (
            <li key={section.key} className={`trace-section ${section.status}${isFirewall ? " firewall-section" : ""}${firewallFlag ? " firewall-flag" : ""}${section.header?.event.kind === "attachment" ? " has-ocr" : ""}`}>
              <button
                type="button"
                className="trace-section-head"
                disabled={!grouped && !(head && (head.event.input || head.event.output))}
                aria-expanded={grouped ? open : head && (head.event.input || head.event.output) ? detail === head.key : undefined}
                onClick={() => {
                  if (grouped) setChoice((c) => ({ ...c, [section.key]: !open }));
                  else if (head && (head.event.input || head.event.output)) setDetail(detail === head.key ? undefined : head.key);
                }}
              >
                <span className="trace-icon" role={firewallFlag ? "img" : undefined} aria-label={firewallFlag ? (section.status === "failed" ? "Firewall error" : "Firewall flagged") : undefined} aria-hidden={!firewallFlag}>{icon(section.status, firewallFlag)}</span>
                <span className={`trace-title ${section.status === "running" ? "shimmer-text" : ""}`}>{section.title}</span>
                {grouped && <span className="trace-count">{section.rows.length}</span>}
                {grouped && <ChevronRight size={14} className={`trace-chevron ${open ? "open" : ""}`} />}
                <time>{time(section.at)}</time>
              </button>
              {!grouped && head && detail === head.key && <Detail event={head.event} />}
              {grouped && open && (
                <ol className="trace-rows">
                  {section.rows.map((row) => {
                    const hasDetail = !!(row.event.input || row.event.output);
                    const rowFlag = section.key === "firewall" && (row.status === "warning" || row.status === "failed");
                    return (
                      <li key={row.key} className={`trace-row ${row.status}${rowFlag ? " firewall-flag" : ""}${row.event.kind === "attachment" ? " ocr-step" : ""}`}>
                        <button type="button" className="trace-row-head" disabled={!hasDetail}
                          aria-expanded={hasDetail ? detail === row.key : undefined}
                          onClick={() => setDetail(detail === row.key ? undefined : row.key)}>
                          <span className="trace-icon" role={rowFlag ? "img" : undefined} aria-label={rowFlag ? (row.status === "failed" ? "Firewall error" : "Firewall flagged") : undefined} aria-hidden={!rowFlag}>{icon(row.status, rowFlag)}</span>
                          <span className={row.status === "running" ? "shimmer-text" : ""}>{row.label}</span>
                          <time>{time(row.startedAt)}</time>
                        </button>
                        {detail === row.key && <Detail event={row.event} />}
                      </li>
                    );
                  })}
                </ol>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function Detail({ event }: { event: TraceEvent }) {
  return (
    <div className="trace-detail">
      {event.input && <pre><strong>Input</strong>{"\n"}<Code text={event.input} /></pre>}
      {event.output && <pre><strong>Output</strong>{"\n"}<Code text={event.output} /></pre>}
    </div>
  );
}

const TOKEN = /("(?:\\.|[^"\\])*")(\s*:)?|\b(true|false|null)\b|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
const PLACEHOLDER = /(<[A-Za-z][A-Za-z0-9_]*>)/g;

/** Placeholders (<Placeholder_Eth_name1>) inside any text get their own colour. */
function withPlaceholders(text: string, base: string, key: string) {
  return text.split(PLACEHOLDER).map((part, i) =>
    /^<[A-Za-z][A-Za-z0-9_]*>$/.test(part)
      ? <span key={`${key}-${i}`} className="json-ph">{part}</span>
      : part && <span key={`${key}-${i}`} className={base}>{part}</span>,
  );
}

/**
 * A field whose value is itself JSON, as a real object. Tool results often carry a stringified payload, which
 * otherwise renders as one long escaped line ("{\"status\":\"built\",...}") and is the part worth reading.
 */
function expandNestedJson(value: unknown, depth = 0): unknown {
  if (depth > 4) return value;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^[[{]/.test(trimmed)) return value;
    try {
      return expandNestedJson(JSON.parse(trimmed), depth + 1);
    } catch {
      return value;
    }
  }
  if (Array.isArray(value)) return value.map((v) => expandNestedJson(v, depth + 1));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandNestedJson(v, depth + 1)]));
  }
  return value;
}

/** JSON is pretty-printed and coloured by token type; anything else is shown as plain text. */
function Code({ text }: { text: string }) {
  let pretty: string;
  try {
    pretty = JSON.stringify(expandNestedJson(JSON.parse(text)), null, 2);
  } catch {
    return <>{withPlaceholders(text, "", "t")}</>;
  }
  const out: ReactNode[] = [];
  let last = 0;
  for (const match of pretty.matchAll(TOKEN)) {
    const at = match.index ?? 0;
    if (at > last) out.push(pretty.slice(last, at));
    const [, str, colon, literal, num] = match;
    if (str !== undefined) {
      out.push(...withPlaceholders(str, colon ? "json-key" : "json-string", `s${at}`));
      if (colon) out.push(colon);
    } else if (literal !== undefined) out.push(<span key={`l${at}`} className="json-literal">{literal}</span>);
    else if (num !== undefined) out.push(<span key={`n${at}`} className="json-number">{num}</span>);
    last = at + match[0].length;
  }
  out.push(pretty.slice(last));
  return <>{out}</>;
}
