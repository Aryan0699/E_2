import { useMemo, useState } from "react";

import { appConfig } from "../../config/env";
import { wagmiConfig } from "../wallet/wagmi";
import { createExecutionApi } from "./api";
import { ExecutionPanel } from "./ExecutionPanel";
import "./execution.css";

/** The ticket named by ?ticket=<id> (the assistant links here), or "" when there is none. */
export function ticketIdFromUrl(): string {
  return new URLSearchParams(window.location.search).get("ticket")?.trim() ?? "";
}

/**
 * Review and send one execution ticket: what the simulation found, approve, then each step from the user's own
 * wallet, with live progress over SSE. Opens ?ticket=<id>, or asks for an id.
 */
export function ExecutionView({ onClose }: { onClose?: () => void }) {
  const api = useMemo(
    () =>
      createExecutionApi({
        baseUrl: appConfig.executionApiUrl,
        ...(appConfig.devUser ? { headers: () => ({ "x-dev-user": appConfig.devUser! }) } : {}),
      }),
    [],
  );
  const [ticketId, setTicketId] = useState(ticketIdFromUrl);
  const [draft, setDraft] = useState("");

  if (!wagmiConfig) {
    return (
      <div className="execution-view">
        <p className="notice warn">
          No chain is configured. Set VITE_CHAIN_IDS and VITE_RPC_URL_&lt;id&gt; for each chain (see
          frontend/.env.example).
        </p>
      </div>
    );
  }

  return (
    <div className="execution-view">
      {onClose && (
        <div className="row">
          <button type="button" onClick={onClose}>
            ← Back
          </button>
        </div>
      )}
      {ticketId ? (
        <ExecutionPanel key={ticketId} api={api} ticketId={ticketId} />
      ) : (
        <form
          className="panel"
          onSubmit={(event) => {
            event.preventDefault();
            const id = draft.trim();
            if (!id) return;
            window.history.replaceState(null, "", `?ticket=${encodeURIComponent(id)}`);
            setTicketId(id);
          }}
        >
          <h1>Review transaction</h1>
          <label>
            Ticket id
            <input
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder="ticket id from the assistant"
            />
          </label>
          <div className="row">
            <button type="submit" className="primary">
              Open
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
