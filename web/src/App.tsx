import { useMemo, useState } from 'react';

import { appConfig } from './config.js';
import { createExecutionApi } from './execution/api.js';
import { ExecutionPanel } from './execution/ExecutionPanel.js';

/** Opens the request named by ?ticket=<id> (the assistant links here), or asks for an id. */
export function App() {
  const api = useMemo(() => createExecutionApi({
    baseUrl: appConfig.executionApiUrl,
    ...(appConfig.devUser ? { headers: () => ({ 'x-dev-user': appConfig.devUser! }) } : {}),
  }), []);
  const [ticketId, setTicketId] = useState(() => new URLSearchParams(window.location.search).get('ticket') ?? '');
  const [draft, setDraft] = useState('');

  return (
    <main>
      {ticketId ? (
        <ExecutionPanel api={api} ticketId={ticketId} />
      ) : (
        <form
          className="panel"
          onSubmit={(event) => {
            event.preventDefault();
            const id = draft.trim();
            if (!id) return;
            window.history.replaceState(null, '', `?ticket=${encodeURIComponent(id)}`);
            setTicketId(id);
          }}
        >
          <h1>Review transaction</h1>
          <label>
            Request id
            <input value={draft} onChange={(event) => setDraft(event.target.value)} placeholder="ticket id from the assistant" />
          </label>
          <button type="submit" className="primary">Open</button>
        </form>
      )}
    </main>
  );
}
