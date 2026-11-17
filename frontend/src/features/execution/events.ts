import type { RealtimeClient } from "../realtime/socket";
import type { TicketUpdate } from "./types.js";

export interface TicketStreamOptions {
  /** The page's shared WebSocket client (signed in with the session token). */
  readonly client: RealtimeClient;
  readonly ticketId: string;
  readonly onUpdate: (update: TicketUpdate) => void;
  /** Connected and signed in (true) or waiting to reconnect (false). */
  readonly onConnection?: (connected: boolean) => void;
  /** The server refused to follow this ticket (401 not signed in, 404 no such ticket for this user, …). */
  readonly onRefused?: (status: number) => void;
}

export interface TicketStream {
  close(): void;
}

/** HTTP-style status for a refusal code, so the screen can say what happened. */
export function refusalStatus(code: string): number {
  switch (code) {
    case "TICKET_NOT_FOUND":
      return 404;
    case "TICKET_EXPIRED":
      return 410;
    case "TOO_MANY_SUBSCRIPTIONS":
      return 429;
    case "NOT_AUTHENTICATED":
    case "TOKEN_INVALID":
    case "TOKEN_EXPIRED":
    case "SESSION_ENDED":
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
