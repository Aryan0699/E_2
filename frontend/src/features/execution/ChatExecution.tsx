import { createContext, useContext } from 'react';

import type { RealtimeClient } from '../realtime/socket';
import type { ExecutionApi } from './api.js';
import { ExecutionPanel } from './ExecutionPanel';
import './execution.css';

/** The signed-in session's ticket API and live-updates socket, provided by the live chat. */
export interface ExecutionDeps {
  readonly api: ExecutionApi;
  readonly client: RealtimeClient;
}

export const ExecutionDepsContext = createContext<ExecutionDeps | undefined>(undefined);

/**
 * A transaction started in the chat: what will happen (from the simulation the assistant checked), then the wallet
 * opens for each step. It tells; it does not ask. Without a signed-in session (mock chat) it only names the ticket.
 */
export function ChatExecution({ ticketId, autoStart }: { readonly ticketId: string; readonly autoStart: boolean }) {
  const deps = useContext(ExecutionDepsContext);
  if (!deps) return <div className="message-bubble">Transaction {ticketId} is ready in Activity.</div>;
  return (
    <div className="execution-view chat-execution">
      <ExecutionPanel api={deps.api} client={deps.client} ticketId={ticketId} mode="auto" autoStart={autoStart} />
    </div>
  );
}
