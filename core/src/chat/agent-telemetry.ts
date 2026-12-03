// agent-telemetry.ts
// Architecture-neutral record of what happened in a chat turn: tool calls, model usage, gate decisions,
// firewall verdicts and turn boundaries. Written by core for every runtime (minimal, planned, or any
// future CHAT_AGENT_MODULE), so evaluation never has to parse a runtime's console output.
// Only placeholder/redacted text is stored; payload fields are capped.

import { execute, query } from '../db/index.js';

export interface TelemetryEvent {
  readonly id: number;
  readonly turnId: string;
  /** tool_call | model_usage | decision | firewall | turn_start | turn_end | runtime */
  readonly type: string;
  readonly component: string | null;
  readonly data: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
}

const MAX_FIELD = 4000;

/** Caps string fields without breaking the surrounding JSON document. */
function cap(data: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined).map(([k, v]) =>
    [k, typeof v === 'string' && v.length > MAX_FIELD ? `${v.slice(0, MAX_FIELD)}… [truncated ${v.length - MAX_FIELD} chars]` : v]));
}

export const agentTelemetry = {
  record(scope: { userId: string; chatSessionId: string; turnId: string }, type: string, component: string | null, data: Record<string, unknown> = {}): void {
    execute(
      'INSERT INTO agent_telemetry (user_id, chat_session_id, turn_id, type, component, data_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [scope.userId, scope.chatSessionId, scope.turnId, type, component, JSON.stringify(cap(data)), Date.now()],
    );
  },
  list(userId: string, turnId: string, after = 0): TelemetryEvent[] {
    return query<{ id: number; turn_id: string; type: string; component: string | null; data_json: string; created_at: number }>(
      'SELECT id, turn_id, type, component, data_json, created_at FROM agent_telemetry WHERE user_id = ? AND turn_id = ? AND id > ? ORDER BY id LIMIT 2000',
      [userId, turnId, after],
    ).map((row) => ({ id: row.id, turnId: row.turn_id, type: row.type, component: row.component,
      data: JSON.parse(row.data_json) as Record<string, unknown>, createdAt: row.created_at }));
  },
  /** All turns of a chat, for multi-turn evaluation. */
  listSession(userId: string, chatSessionId: string): TelemetryEvent[] {
    return query<{ id: number; turn_id: string; type: string; component: string | null; data_json: string; created_at: number }>(
      'SELECT id, turn_id, type, component, data_json, created_at FROM agent_telemetry WHERE user_id = ? AND chat_session_id = ? ORDER BY id LIMIT 10000',
      [userId, chatSessionId],
    ).map((row) => ({ id: row.id, turnId: row.turn_id, type: row.type, component: row.component,
      data: JSON.parse(row.data_json) as Record<string, unknown>, createdAt: row.created_at }));
  },
};
