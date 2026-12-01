import { useState } from "react";
import { ChevronDown } from "lucide-react";
import type { TraceEvent } from "../chat/backend";
import { TraceTimeline } from "../chat/TraceTimeline";
import { transactionsService } from "../../services/transactionsService";

/**
 * The redacted execution log for one ticket (advanced mode). Hidden until the user opens it;
 * the log is fetched on first open. Empty when the request ran with advanced mode off.
 */
export function ExecutionLog({ ticketId }: { ticketId: string }) {
  const [open, setOpen] = useState(false);
  const [events, setEvents] = useState<TraceEvent[]>();
  const [error, setError] = useState("");

  async function toggle() {
    const next = !open;
    setOpen(next);
    if (next && !events) {
      setError("");
      try {
        setEvents(await transactionsService.trace(ticketId));
      } catch (caught) {
        setError((caught as Error).message);
      }
    }
  }

  return (
    <section className="execution-log">
      <button type="button" className="execution-log-toggle" aria-expanded={open} onClick={() => void toggle()}>
        <ChevronDown size={15} className={open ? "open" : ""} />
        Execution log
        <span className="advanced-badge">Advanced</span>
      </button>
      {open && (
        <>
          {!events && !error && <p className="muted">Loading the log…</p>}
          {error && <p className="notice warn">Could not load the log: {error}</p>}
          {events?.length === 0 && (
            <p className="muted">No log for this transaction. Turn on Advanced mode in Settings before asking, and the next requests will keep one.</p>
          )}
          {!!events?.length && <TraceTimeline events={events} />}
          <p className="execution-log-note">Shown with your real names and addresses. Keys, passwords and signatures stay hidden.</p>
        </>
      )}
    </section>
  );
}
