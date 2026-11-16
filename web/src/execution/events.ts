import { FINAL_STATUSES, type TicketUpdate } from './types.js';

export interface SseEvent {
  readonly event: string;
  readonly data: string;
}

/**
 * Incremental Server-Sent Events parser (the WHATWG event-stream format): feed it text as it arrives, get complete
 * events back. Comments (`: ping`) are skipped; `retry:` updates `retryMs`.
 */
export class SseParser {
  #buffer = '';
  retryMs: number | undefined;

  push(text: string): SseEvent[] {
    this.#buffer += text.replace(/\r\n?/g, '\n');
    const events: SseEvent[] = [];
    for (let end = this.#buffer.indexOf('\n\n'); end >= 0; end = this.#buffer.indexOf('\n\n')) {
      const block = this.#buffer.slice(0, end);
      this.#buffer = this.#buffer.slice(end + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (line === '' || line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
        else if (field === 'retry' && /^\d+$/.test(value)) this.retryMs = Number(value);
      }
      if (data.length > 0) events.push({ event, data: data.join('\n') });
    }
    return events;
  }
}

export interface TicketStreamOptions {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly onUpdate: (update: TicketUpdate) => void;
  /** Connected (true) or waiting to reconnect (false). */
  readonly onConnection?: (connected: boolean) => void;
  /** The server refused the stream (e.g. 401, 404); no reconnect. */
  readonly onRefused?: (status: number) => void;
  readonly fetch?: typeof fetch;
  /** Until the server sends `retry:`. Default 3000. */
  readonly retryMs?: number;
}

export interface TicketStream {
  close(): void;
}

/**
 * Follows a ticket's SSE stream with `fetch` (works with cookies, and with headers, which a browser EventSource
 * cannot send). Reconnects after a drop; each connection starts with the full current state, so nothing is lost.
 * Stops on its own after a final state, or when the server refuses with a 4xx.
 */
export function openTicketStream(options: TicketStreamOptions): TicketStream {
  const doFetch = options.fetch ?? ((input, init) => fetch(input, init));
  const abort = new AbortController();
  let finished = false;

  void (async () => {
    let retryMs = options.retryMs ?? 3_000;
    while (!abort.signal.aborted && !finished) {
      try {
        const response = await doFetch(options.url, {
          credentials: 'include',
          headers: { accept: 'text/event-stream', ...options.headers },
          signal: abort.signal,
        });
        if (response.status >= 400 && response.status < 500) {
          options.onRefused?.(response.status);
          return;
        }
        if (!response.ok || !response.body) throw new Error(`stream answered ${response.status}`);
        options.onConnection?.(true);
        const parser = new SseParser();
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          for (const event of parser.push(decoder.decode(value, { stream: true }))) {
            if (event.event !== 'ticket') continue;
            const update = JSON.parse(event.data) as TicketUpdate;
            options.onUpdate(update);
            if (FINAL_STATUSES.has(update.ticket.status)) finished = true;
          }
        }
        retryMs = parser.retryMs ?? retryMs;
      } catch {
        if (abort.signal.aborted) return;
      }
      if (finished || abort.signal.aborted) return;
      options.onConnection?.(false);
      await new Promise((resolve) => setTimeout(resolve, retryMs));
    }
  })();

  return {
    close: () => abort.abort(),
  };
}
