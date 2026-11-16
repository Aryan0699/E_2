import { useCallback, useEffect, useRef, useState } from 'react';

import type { ExecutionApi } from './api.js';
import { openTicketStream } from './events.js';
import type { TicketUpdate } from './types.js';

export interface TicketState {
  readonly update: TicketUpdate | undefined;
  readonly connected: boolean;
  /** The server refused the stream (401 not signed in, 404 no such ticket for this user). */
  readonly refused: number | undefined;
  /** Resolves with the first update (current or future) that matches. */
  readonly waitFor: (predicate: (update: TicketUpdate) => boolean) => Promise<TicketUpdate>;
}

/** Follows one ticket live over SSE. The first update is the current state; every change is pushed after that. */
export function useTicket(api: ExecutionApi, ticketId: string | undefined): TicketState {
  const [update, setUpdate] = useState<TicketUpdate>();
  const [connected, setConnected] = useState(false);
  const [refused, setRefused] = useState<number>();
  const latest = useRef<TicketUpdate | undefined>(undefined);
  const waiters = useRef(new Set<{ predicate: (u: TicketUpdate) => boolean; resolve: (u: TicketUpdate) => void }>());

  useEffect(() => {
    latest.current = undefined;
    setUpdate(undefined);
    setRefused(undefined);
    if (!ticketId) return undefined;
    const stream = openTicketStream({
      url: api.eventsUrl(ticketId),
      headers: api.headers(),
      onUpdate: (next) => {
        latest.current = next;
        setUpdate(next);
        for (const waiter of [...waiters.current]) {
          if (waiter.predicate(next)) {
            waiters.current.delete(waiter);
            waiter.resolve(next);
          }
        }
      },
      onConnection: setConnected,
      onRefused: setRefused,
    });
    return () => stream.close();
  }, [api, ticketId]);

  const waitFor = useCallback((predicate: (u: TicketUpdate) => boolean) => {
    const now = latest.current;
    if (now && predicate(now)) return Promise.resolve(now);
    return new Promise<TicketUpdate>((resolve) => waiters.current.add({ predicate, resolve }));
  }, []);

  return { update, connected, refused, waitFor };
}
