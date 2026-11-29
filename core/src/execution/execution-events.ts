import type { ExecutionStepRecord, ExecutionTicket } from '../domain/execution-ticket.js';

/**
 * A ticket changed. Carries the whole current state (not a diff), so a listener that missed earlier updates is
 * still correct after the next one. HOST ONLY: holds the owner's real values; deliver it only to the owner.
 */
export interface TicketUpdate {
  readonly ticket: ExecutionTicket;
  readonly steps: readonly ExecutionStepRecord[];
  /**
   * Set when something happened that the state alone does not show: a reported transaction turned out not to be
   * for this ticket (further wallet prompts stop; the hash remains recorded). `txHash` names the transaction it is
   * about, so a client can tell it apart from an earlier notice.
   */
  readonly notice?: { readonly stepIndex: number; readonly code: 'tx_not_for_ticket'; readonly txHash: string };
}

/**
 * Fan-out of ticket updates to whoever is watching a ticket (e.g. an SSE stream). The database stays the source of
 * truth: an update is a nudge with a snapshot, and a new listener reads the current state first.
 *
 * In-process is enough while the app database is one SQLite file (one instance). Several instances would need an
 * implementation over a shared bus (Redis pub/sub, Postgres LISTEN/NOTIFY); nothing else changes.
 */
export interface ExecutionEvents {
  publish(update: TicketUpdate): void;
  /** Returns the unsubscribe function. */
  subscribe(ticketId: string, listener: (update: TicketUpdate) => void): () => void;
}

export function createInProcessExecutionEvents(): ExecutionEvents & { listenerCount(ticketId?: string): number } {
  const listeners = new Map<string, Set<(update: TicketUpdate) => void>>();
  return {
    publish(update) {
      for (const listener of [...(listeners.get(update.ticket.id) ?? [])]) {
        try {
          listener(update);
        } catch {
          // One broken listener (e.g. a closed connection) must not stop the others.
        }
      }
    },
    subscribe(ticketId, listener) {
      let set = listeners.get(ticketId);
      if (!set) {
        set = new Set();
        listeners.set(ticketId, set);
      }
      set.add(listener);
      return () => {
        const current = listeners.get(ticketId);
        current?.delete(listener);
        if (current?.size === 0) listeners.delete(ticketId);
      };
    },
    listenerCount(ticketId) {
      if (ticketId !== undefined) return listeners.get(ticketId)?.size ?? 0;
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    },
  };
}
