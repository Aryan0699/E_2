import { execute, query, queryOne } from '../db/index.js';

/** User-facing events only. Never put vault values, credentials, or raw provider responses here. */
export interface ChatTraceEvent {
  readonly id: number;
  readonly turnId: string;
  readonly kind: string;
  readonly label: string;
  readonly status: 'running' | 'success' | 'warning' | 'failed';
  readonly input?: string;
  readonly output?: string;
  readonly stepIndex?: number;
  readonly ticketId?: string;
  readonly createdAt: number;
}

export type ChatTraceDetails = Omit<ChatTraceEvent, 'id' | 'turnId' | 'createdAt'>;
// Tool input/output is what advanced mode is for: 4 KB cut a contract report or a simulation result in half, right
// where the reason for a failure sits. These rows are the owner's own and are never sent to a model.
const MAX_DETAIL = 16_000;
const trim = (value: string | undefined): string | undefined => value?.slice(0, MAX_DETAIL);
const listeners = new Map<string, Set<(event: ChatTraceEvent) => void>>();
const key = (userId: string, sessionId: string, turnId: string) => `${userId}:${sessionId}:${turnId}`;
let onTicket: ((ticketId: string, scope: { userId: string; sessionId: string; turnId: string }) => void) | undefined;

export const chatTrace = {
  enabled(userId: string): boolean {
    return queryOne<{ advanced_mode_enabled: number }>('SELECT advanced_mode_enabled FROM users WHERE user_id = ?', [userId])?.advanced_mode_enabled === 1;
  },
  setEnabled(userId: string, enabled: boolean): void {
    execute('UPDATE users SET advanced_mode_enabled = ? WHERE user_id = ?', [enabled ? 1 : 0, userId]);
  },
  start(userId: string, sessionId: string, turnId: string): boolean {
    if (!this.enabled(userId)) return false;
    this.append(userId, sessionId, turnId, { kind: 'turn', label: 'Request received', status: 'running' });
    return true;
  },
  append(userId: string, sessionId: string, turnId: string, details: ChatTraceDetails): ChatTraceEvent {
    const createdAt = Date.now();
    const payload = {
      kind: details.kind, label: details.label, status: details.status,
      ...(details.input === undefined ? {} : { input: details.kind === 'reply' && details.label === 'Request blocked' ? details.input : trim(details.input)! }),
      ...(details.output === undefined ? {} : { output: trim(details.output)! }),
      ...(details.stepIndex === undefined ? {} : { stepIndex: details.stepIndex }),
      ...(details.ticketId === undefined ? {} : { ticketId: details.ticketId }),
    };
    const result = execute(
      'INSERT INTO chat_trace_events (user_id, chat_session_id, turn_id, kind, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      [userId, sessionId, turnId, details.kind, JSON.stringify(payload), createdAt],
    );
    const event: ChatTraceEvent = { id: Number(result.lastInsertRowid), turnId, createdAt, ...payload };
    for (const listener of listeners.get(key(userId, sessionId, turnId)) ?? []) listener(event);
    if (details.kind === 'ticket' && details.ticketId) onTicket?.(details.ticketId, { userId, sessionId, turnId });
    return event;
  },
  onTicket(listener: typeof onTicket): void { onTicket = listener; },
  watchTicket(ticketId: string, scope: { userId: string; sessionId: string; turnId: string }): void {
    onTicket?.(ticketId, scope);
  },
  list(userId: string, sessionId: string, turnId: string, after = 0): ChatTraceEvent[] {
    const rows = query<{ id: number; payload_json: string; created_at: number }>(
      'SELECT id, payload_json, created_at FROM chat_trace_events WHERE user_id = ? AND chat_session_id = ? AND turn_id = ? AND id > ? ORDER BY id LIMIT 500',
      [userId, sessionId, turnId, after],
    );
    return rows.map((row) => ({ id: row.id, turnId, createdAt: row.created_at, ...JSON.parse(row.payload_json) as ChatTraceDetails }));
  },
  subscribe(userId: string, sessionId: string, turnId: string, listener: (event: ChatTraceEvent) => void): () => void {
    const id = key(userId, sessionId, turnId);
    const group = listeners.get(id) ?? new Set();
    group.add(listener);
    listeners.set(id, group);
    return () => { group.delete(listener); if (!group.size) listeners.delete(id); };
  },
  hasTurn(userId: string, sessionId: string, turnId: string): boolean {
    return Boolean(queryOne('SELECT 1 FROM chat_trace_events WHERE user_id = ? AND chat_session_id = ? AND turn_id = ? LIMIT 1', [userId, sessionId, turnId]));
  },
  ticketId(userId: string, sessionId: string, turnId: string): string | undefined {
    const row = queryOne<{ payload_json: string }>(
      "SELECT payload_json FROM chat_trace_events WHERE user_id = ? AND chat_session_id = ? AND turn_id = ? AND kind = 'ticket' ORDER BY id DESC LIMIT 1",
      [userId, sessionId, turnId],
    );
    return row ? (JSON.parse(row.payload_json) as ChatTraceDetails).ticketId : undefined;
  },
  /** The trace of the chat turn that created a ticket; null when that turn had advanced mode off. */
  forTicket(userId: string, ticketId: string): ChatTraceEvent[] | null {
    return this.forTicketScoped(userId, ticketId)?.events ?? null;
  },
  /** Like forTicket, with the chat the events belong to (for restoring placeholders). */
  forTicketScoped(userId: string, ticketId: string): { chatSessionId: string; events: ChatTraceEvent[] } | null {
    const row = queryOne<{ chat_session_id: string; turn_id: string }>(
      "SELECT chat_session_id, turn_id FROM chat_trace_events WHERE user_id = ? AND kind = 'ticket' AND json_extract(payload_json, '$.ticketId') = ? ORDER BY id DESC LIMIT 1",
      [userId, ticketId],
    );
    return row ? { chatSessionId: row.chat_session_id, events: this.list(userId, row.chat_session_id, row.turn_id) } : null;
  },
  latestExecution(userId: string, sessionId: string, turnId: string): ChatTraceDetails | undefined {
    const row = queryOne<{ payload_json: string }>(
      "SELECT payload_json FROM chat_trace_events WHERE user_id = ? AND chat_session_id = ? AND turn_id = ? AND kind = 'execution' ORDER BY id DESC LIMIT 1",
      [userId, sessionId, turnId],
    );
    return row ? JSON.parse(row.payload_json) as ChatTraceDetails : undefined;
  },
  blockedReplies(userId: string, sessionId: string): { turnId: string; content: string; userMessage: string; createdAt: number }[] {
    const rows = query<{ turn_id: string; payload_json: string; created_at: number }>(
      "SELECT turn_id, payload_json, created_at FROM chat_trace_events WHERE user_id = ? AND chat_session_id = ? AND kind = 'reply' ORDER BY id",
      [userId, sessionId],
    );
    return rows.flatMap((row) => {
      const details = JSON.parse(row.payload_json) as ChatTraceDetails;
      return details.label === 'Request blocked' && details.output
        ? [{ turnId: row.turn_id, content: details.output, userMessage: details.input ?? '[Message blocked by input firewall]', createdAt: row.created_at }]
        : [];
    });
  },
};

/**
 * The event as its owner sees it: placeholders in the label, input and output replaced with real
 * values. Stored events keep their placeholders; only what is sent to the owner is restored.
 */
export function restoreTraceEvent(event: ChatTraceEvent, restore: (text: string) => string): ChatTraceEvent {
  return {
    ...event,
    label: restore(event.label),
    ...(event.input === undefined ? {} : { input: restore(event.input) }),
    ...(event.output === undefined ? {} : { output: restore(event.output) }),
  };
}
