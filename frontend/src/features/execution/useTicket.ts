import { useCallback, useEffect, useRef, useState } from 'react';

import type { RealtimeClient, SubmittedStepRef } from '../realtime/socket';
import type { TicketUpdate } from './types.js';
// app session verification, retries and clear the scheduled checks 
export interface TicketStreamOptions {
  readonly client: RealtimeClient;
  readonly ticketId: string;
  readonly onUpdate: (update: TicketUpdate) => void;
  readonly onConnection?: (connected: boolean) => void;
  readonly onRefused?: (status: number) => void;
}

export interface TicketStream {
  close(): void;
}

/** HTTP-style status for a refusal code, so the screen can say what happened. */
export function refusalStatus(code: string): number {
  switch (code) {
    case 'TICKET_NOT_FOUND':
      return 404;
    case 'TICKET_EXPIRED':
      return 410;
    case 'TOO_MANY_SUBSCRIPTIONS':
      return 429;
    case 'NOT_AUTHENTICATED':
    case 'TOKEN_INVALID':
    case 'TOKEN_EXPIRED':
    case 'SESSION_ENDED':
      return 401;
    default:
      return 400;
  }
}

/**
 * Follows a ticket over the shared WebSocket: the current state at once, then every change. After a reconnect the
 * client subscribes again and gets the full current state, so nothing is lost. Nothing follows a final state.
 */
export function openTicketStream(options: TicketStreamOptions): TicketStream {
  const stopConnection = options.onConnection ? options.client.onConnection(options.onConnection) : () => undefined;
  const stopTicket = options.client.subscribeTicket(options.ticketId, {
    onUpdate: options.onUpdate,
    onError: (code) => options.onRefused?.(refusalStatus(code)),
  });
  return {
    close() {
      stopTicket();
      stopConnection();
    },
  };
}

export interface TicketState {
  readonly update: TicketUpdate | undefined;
  readonly connected: boolean;
  /** The server refused the stream (401 not signed in, 404 no such ticket for this user). */
  readonly refused: number | undefined;
  /** Resolves with the first update (current or future) that matches. */
  readonly waitFor: (predicate: (update: TicketUpdate) => boolean) => Promise<TicketUpdate | undefined>;
}

interface SubmittedCheck {
  step: SubmittedStepRef;
  timer?: ReturnType<typeof setTimeout>;
}

/** Verify persisted submitted steps for the app session, including tickets outside the review screen. */
export function watchSubmittedSteps(client: RealtimeClient, onChange?: () => void): () => void {
  const active = new Map<string, SubmittedCheck>();
  const keyFor = ({ ticketId, stepIndex }: SubmittedStepRef) => `${ticketId}#${stepIndex}`;
  const remove = (key: string) => {
    clearTimeout(active.get(key)?.timer);
    active.delete(key);
  };
  const disconnect = client.onConnection((connected) => {
    if (!connected) for (const key of active.keys()) remove(key);
  });
  client.watchSubmitted((steps, ticketId) => {
    if (!client.connected) return;
    const present = new Set(steps.map(keyFor));
    let changed = ticketId === undefined;
    for (const [key, check] of active) {
      if ((ticketId === undefined || ticketId === check.step.ticketId) && !present.has(key)) {
        remove(key);
        changed = true;
      }
    }
    for (const step of steps) {
      const key = keyFor(step);
      if (active.has(key)) continue;
      const check: SubmittedCheck = { step };
      active.set(key, check);
      changed = true;
      let delay = 1_000;
      const verify = async () => {
        await client.verifyStep(step.ticketId, step.stepIndex);
        if (active.get(key) !== check || !client.connected) return;
        check.timer = setTimeout(() => void verify(), delay);
        delay = Math.min(delay * 2, 15_000);
      };
      void verify();
    }
    if (changed) onChange?.();
  });
  return () => {
    disconnect();
    for (const key of active.keys()) remove(key);
    client.close();
  };
}

/** Follows one ticket live over the app-session WebSocket. */
export function useTicket(client: RealtimeClient, ticketId: string | undefined): TicketState {
  const [update, setUpdate] = useState<TicketUpdate>();
  const [connected, setConnected] = useState(false);
  const [refused, setRefused] = useState<number>();
  const latest = useRef<TicketUpdate | undefined>(undefined);
  const waiters = useRef(new Set<{ predicate: (u: TicketUpdate) => boolean; resolve: (u: TicketUpdate | undefined) => void }>());

  useEffect(() => {
    latest.current = undefined;
    setUpdate(undefined);
    setRefused(undefined);
    if (!ticketId) return undefined;
    const stream = openTicketStream({
      client,
      ticketId,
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
    const pending = waiters.current;
    return () => {
      stream.close();
      for (const waiter of pending) waiter.resolve(undefined);
      pending.clear();
    };
  }, [client, ticketId]);

  const waitFor = useCallback((predicate: (u: TicketUpdate) => boolean) => {
    const now = latest.current;
    if (now && predicate(now)) return Promise.resolve(now);
    return new Promise<TicketUpdate | undefined>((resolve) => waiters.current.add({ predicate, resolve }));
  }, []);

  return { update, connected, refused, waitFor };
}
