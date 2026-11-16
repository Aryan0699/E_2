import { execute, query } from '../db/index.js';

/**
 * Records of MCP tool calls that ended because the client cancelled them (or the
 * connection closed). Backed by the tool_aborts table (migration v5). A row is
 * written once and never updated. Tool arguments are never stored.
 */

/** Longest cancel reason kept; the table's CHECK enforces the same limit. */
export const MAX_ABORT_REASON_LENGTH = 200;

export interface RecordToolAbortInput {
  /** Registered tool name, e.g. "reference_calculator". */
  readonly tool: string;
  /** The MCP JSON-RPC request id, if known. */
  readonly requestId?: string | number | null;
  /** Abort reason from the client (often a string). Anything else is stored as null. */
  readonly reason?: unknown;
  /** How long the call ran before the abort, in milliseconds. */
  readonly durationMs: number;
  /** Unix milliseconds; defaults to now. */
  readonly now?: number;
}

export interface ToolAbortRecord {
  readonly id: number;
  readonly tool: string;
  readonly requestId: string | null;
  readonly reason: string | null;
  readonly durationMs: number;
  /** Unix milliseconds. */
  readonly abortedAt: number;
}

interface Row {
  id: number;
  tool: string;
  request_id: string | null;
  reason: string | null;
  duration_ms: number;
  aborted_at: number;
}

const COLUMNS = 'id, tool, request_id, reason, duration_ms, aborted_at';

/** Stores one aborted call. Returns the new row id. Throws if the database write fails. */
export function recordToolAbort(input: RecordToolAbortInput): number {
  const result = execute(
    `INSERT INTO tool_aborts (tool, request_id, reason, duration_ms, aborted_at)
     VALUES (@tool, @requestId, @reason, @durationMs, @abortedAt)`,
    {
      tool: input.tool,
      requestId: input.requestId === undefined || input.requestId === null ? null : String(input.requestId),
      reason: safeReason(input.reason),
      durationMs: Math.max(0, Math.round(Number.isFinite(input.durationMs) ? input.durationMs : 0)),
      abortedAt: input.now ?? Date.now(),
    },
  );
  return Number(result.lastInsertRowid);
}

/** Recorded aborts, newest first. Optionally only one tool's. */
export function listToolAborts(options: { readonly tool?: string; readonly limit?: number } = {}): ToolAbortRecord[] {
  const limit = Number.isSafeInteger(options.limit) && options.limit! > 0 ? Math.min(options.limit!, 500) : 50;
  const rows = options.tool === undefined
    ? query<Row>(`SELECT ${COLUMNS} FROM tool_aborts ORDER BY aborted_at DESC, id DESC LIMIT ?`, [limit])
    : query<Row>(
      `SELECT ${COLUMNS} FROM tool_aborts WHERE tool = ? ORDER BY aborted_at DESC, id DESC LIMIT ?`,
      [options.tool, limit],
    );
  return rows.map(toRecord);
}

/** Only plain-string reasons are kept, single-lined and cut to MAX_ABORT_REASON_LENGTH. */
function safeReason(reason: unknown): string | null {
  if (typeof reason !== 'string') return null;
  const clean = reason.replace(/\s+/g, ' ').trim();
  return clean === '' ? null : clean.slice(0, MAX_ABORT_REASON_LENGTH);
}

function toRecord(row: Row): ToolAbortRecord {
  return {
    id: row.id,
    tool: row.tool,
    requestId: row.request_id,
    reason: row.reason,
    durationMs: row.duration_ms,
    abortedAt: row.aborted_at,
  };
}
