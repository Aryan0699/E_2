import { useCallback, useEffect, useMemo, useState } from "react";
import { useConnect, useConnection, useConnectors } from "wagmi";

import { appConfig } from "../../config/env";
import { useAuthSession } from "../auth/useAuthSession";
import { RealtimeClient } from "../realtime/socket";
import { wagmiConfig } from "../wallet/wagmi";
import { createExecutionApi } from "./api";
import { ExecutionLog } from './ExecutionLog';
import { ExecutionPanel } from "./ExecutionPanel";
import { watchSubmittedSteps } from "./useTicket";
import "./execution.css";

/** The ticket named by ?ticket=<id> (the assistant links here), or "" when there is none. */
export function ticketIdFromUrl(): string {
  return new URLSearchParams(window.location.search).get("ticket")?.trim() ?? "";
}

/**
 * Review and send one execution ticket. In order: connect the wallet → sign in with it (SIWE; the session token
 * authorizes REST and the WebSocket) → what the simulation found, approve, each step from the wallet, with live
 * progress over the WebSocket. Opens ?ticket=<id>, or asks for an id.
 */
export function ExecutionView({ onClose, execution }: { onClose?: () => void; execution?: ReturnType<typeof useExecutionSession> }) {
  if (!wagmiConfig || !execution) {
    return (
      <div className="execution-view">
        <p className="notice warn">
          No chain is configured. Set VITE_CHAIN_IDS and VITE_RPC_URL_&lt;id&gt; for each chain (see
          frontend/.env.example).
        </p>
      </div>
    );
  }
  return <SignedInExecution onClose={onClose} execution={execution} />;
}

export function useExecutionSession() {
  const auth = useAuthSession();
  const token = auth.session?.token;
  const [activityRevision, setActivityRevision] = useState(0);
  const refreshActivity = useCallback(() => setActivityRevision((revision) => revision + 1), []);

  const api = useMemo(
    () =>
      createExecutionApi({
        baseUrl: appConfig.executionApiUrl,
        headers: (): Record<string, string> => (token ? { authorization: `Bearer ${token}` } : {}),
      }),
    [token],
  );
  // One socket per session; a new sign-in (or sign-out) replaces it.
  const client = useMemo(
    () => (token ? new RealtimeClient({ url: appConfig.wsUrl, getToken: () => token, onAuthLost: auth.signOut }) : undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- signOut is stable; the socket follows the token only
    [token],
  );
  useEffect(() => client && watchSubmittedSteps(client, refreshActivity), [client, refreshActivity]);
  return { auth, api, client, activityRevision };
}

function SignedInExecution({ onClose, execution }: { onClose?: () => void; execution: ReturnType<typeof useExecutionSession> }) {
  const { address, isConnected } = useConnection();
  const connectors = useConnectors();
  const connect = useConnect();
  const { auth, api, client } = execution;
  const token = auth.session?.token;
  const [ticketId, setTicketId] = useState(ticketIdFromUrl);
  const [draft, setDraft] = useState("");

  const back = onClose && (
    <div className="row">
      <button type="button" onClick={onClose}>
        ← Back
      </button>
    </div>
  );

  if (!isConnected || !address) {
    return (
      <div className="execution-view">
        {back}
        <div className="panel card">
          <h1>Connect your wallet</h1>
          <p className="muted">The transactions are sent from your own wallet; nothing is signed for you.</p>
          <div className="row">
            {connectors.map((connector) => (
              <button
                key={connector.uid}
                type="button"
                className="primary"
                disabled={connect.isPending}
                onClick={() => connect.mutate({ connector })}
              >
                Connect {connector.name}
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  if (!auth.session || !client) {
    return (
      <div className="execution-view">
        {back}
        <div className="panel card">
          <h1>Sign in with your wallet</h1>
          <p className="muted">
            Your wallet asks you to sign a short message proving you own <code>{address}</code>. It sends nothing and
            costs no gas.
          </p>
          {auth.error && <p className="notice warn">{auth.error}</p>}
          <div className="row">
            <button type="button" className="primary" disabled={auth.signingIn} onClick={() => void auth.signIn()}>
              {auth.signingIn ? "Waiting for your wallet…" : "Sign in"}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="execution-view">
      {back}
      {ticketId ? (
        <>
          <ExecutionPanel key={`${ticketId}:${token}`} api={api} client={client} ticketId={ticketId} />
          <ExecutionLog key={`log:${ticketId}`} ticketId={ticketId} />
        </>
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
