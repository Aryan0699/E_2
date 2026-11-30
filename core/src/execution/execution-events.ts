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
   * for this ticket. The step remains in `signing` until the correct hash is reported. `txHash` names the transaction it is
   * about, so a client can tell it apart from an earlier notice.
   */
  readonly notice?: { readonly stepIndex: number; readonly code: 'tx_not_for_ticket'; readonly txHash: string };
}

/**
 * Fan-out of ticket updates to WebSocket subscribers. The database stays the source of
 * truth: an update is a nudge with a snapshot, and a new listener reads the current state first.
 *
 * In-process is enough while the app database is one SQLite file (one instance). Several instances would need an
 * implementation over a shared bus (Redis pub/sub, Postgres LISTEN/NOTIFY); nothing else changes.
 */
export interface ExecutionEvents {
  publish(update: TicketUpdate): void;
  /** Returns the unsubscribe function. */
  subscribe(ticketId: string, listener: (update: TicketUpdate) => void): () => void;
  subscribeUser(userId: string, listener: (update: TicketUpdate) => void): () => void; // for the multiple user across same backend // need discussion 
}

export function createInProcessExecutionEvents(): ExecutionEvents & { listenerCount(ticketId?: string): number } {
  const listeners = new Map<string, Set<(update: TicketUpdate) => void>>();
  function subscribe(key: string, listener: (update: TicketUpdate) => void) {
    const set = listeners.get(key) ?? new Set<(update: TicketUpdate) => void>();
    listeners.set(key, set);
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0 && listeners.get(key) === set) listeners.delete(key);
    };
  }
  return {
    publish(update) {
      for (const listener of [
        ...(listeners.get(`ticket:${update.ticket.id}`) ?? []),
        ...(listeners.get(`user:${update.ticket.userId}`) ?? []),
      ]) {
        try {
          listener(update);
        } catch {
          // One broken listener (e.g. a closed connection) must not stop the others.
        }
      }
    },
    subscribe: (ticketId, listener) => subscribe(`ticket:${ticketId}`, listener),
    subscribeUser: (userId, listener) => subscribe(`user:${userId}`, listener),
    listenerCount(ticketId) {
      if (ticketId !== undefined) return listeners.get(`ticket:${ticketId}`)?.size ?? 0;
      let total = 0;
      for (const set of listeners.values()) total += set.size;
      return total;
    },
  };
}
