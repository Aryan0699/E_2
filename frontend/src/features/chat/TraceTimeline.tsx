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
  planner: { key: "planner", title: "Planner" },
  workflow: { key: "planner", title: "Planner" },
  model: { key: "agent", title: "Builder agent" },
  tool: { key: "agent", title: "Builder agent" },
  simulation: { key: "checks", title: "Simulation and policy checks" },
  orchestrator: { key: "checks", title: "Simulation and policy checks" },
  orchestrator_stage: { key: "checks", title: "Simulation and policy checks" },
  integrity: { key: "checks", title: "Simulation and policy checks" },
  review: { key: "review", title: "Intent reviewer" },
  authorization: { key: "transaction", title: "Transaction" },
  ticket: { key: "transaction", title: "Transaction" },
  execution: { key: "transaction", title: "Transaction" },
};

/** "resolve called" → "resolve completed": both are one step. */
const stepName = (label: string) => label.replace(/\s+(called|completed|failed|finished|started)$/i, "").toLowerCase();

/** A "running" event and the later event that finishes it become one row with the final status. */
function mergeRows(events: TraceEvent[]): Row[] {
  const rows: Row[] = [];
  const open = new Map<string, Row>();
  for (const event of events) {
    const name = `${event.kind}:${stepName(event.label)}`;
    const running = open.get(name);
    // A step reported again while still running (e.g. "awaiting signature" on every poll) stays one row.
    if (running && event.status === "running") {
      running.event = { ...event, input: event.input ?? running.event.input };
      continue;
    }
    // The same finished step logged twice in a row is shown once.
    const previous = rows.at(-1);
    if (previous && previous.status === event.status && `${previous.event.kind}:${stepName(previous.label)}` === name) {
      previous.event = { ...event, input: event.input ?? previous.event.input };
      continue;
    }
    if (running && event.status !== "running") {
      running.status = event.status;
      running.label = event.label;
      running.event = { ...event, input: event.input ?? running.event.input };
      open.delete(name);
      continue;
    }
    const row: Row = { key: String(event.id), label: event.label, status: event.status, event, startedAt: event.createdAt };
    rows.push(row);
    if (event.status === "running") open.set(name, row);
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
    // The firewall's own start/finish event is the section header, not a child row.
    if (row.event.kind === "firewall" && !section.header) section.header = row;
    else section.rows.push(row);
  }
  for (const section of sections) {
    section.status = sectionStatus(section.header ? [section.header, ...section.rows] : section.rows);
  }
  return sections;
}

const icon = (status: Status) => (status === "running" ? "●" : status === "failed" ? "✕" : status === "warning" ? "!" : "✓");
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
          const open = choice[section.key] ?? (section.status === "running" || section.status === "failed");
          const head = section.header ?? section.rows[0];
          return (
            <li key={section.key} className={`trace-section ${section.status}${section.key === "firewall" && section.rows.some((row) => row.event.kind === "attachment") ? " has-ocr" : ""}`}>
              <button
                type="button"
                className="trace-section-head"
                aria-expanded={grouped ? open : undefined}
                onClick={() => {
                  if (grouped) setChoice((c) => ({ ...c, [section.key]: !open }));
                  else if (head && (head.event.input || head.event.output)) setDetail(detail === head.key ? undefined : head.key);
                }}
              >
                <span className="trace-icon" aria-hidden>{icon(section.status)}</span>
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
                    return (
                      <li key={row.key} className={`trace-row ${row.status}${row.event.kind === "attachment" ? " ocr-step" : ""}`}>
                        <button type="button" className="trace-row-head" disabled={!hasDetail}
                          aria-expanded={hasDetail ? detail === row.key : undefined}
                          onClick={() => setDetail(detail === row.key ? undefined : row.key)}>
                          <span className="trace-icon" aria-hidden>{icon(row.status)}</span>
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
