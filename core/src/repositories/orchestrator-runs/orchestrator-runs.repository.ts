import { execute, query, queryOne } from '../../db/index.js';
import type {
  HostContext,
  HostOnlyRecord,
  OrchestratorResult,
  OrchestratorRun,
} from '../../orchestrator/index.js';
import type { ExecutionIntent, SimulationReport } from '../../simulator/index.js';
import { fromJsonString, toJsonString } from './run-json.js';

/** One stored run, with its JSON columns parsed. */
export interface OrchestratorRunRecord {
  readonly id: string;
  readonly userId: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly status: OrchestratorResult['status'];
  readonly intentHash: string | null;
  /** The intent exactly as it was received (may hold references). */
  readonly raw: unknown;
  /** The host-only record as stored (errors reduced to name/code/stage). Private: never show it to the model. */
  readonly final: StoredHostRecord;
  /** The LLM-facing result. */
  readonly result: OrchestratorResult;
  /** The resolved request (ExecutionIntent format); null if resolution failed. Private. */
  readonly intent: ExecutionIntent | null;
  /**
   * The final simulation report (SimulationReport format): the last simulated step's report, covering steps 1..N.
   * Null if nothing was simulated. Private.
   */
  readonly report: SimulationReport | null;
  /** Unix milliseconds. */
  readonly createdAt: number;
}

export type StoredHostRecord = Omit<HostOnlyRecord, 'error'> & {
  readonly error?: { readonly name: string; readonly code?: string; readonly stage?: string };
};

interface Row {
  id: string;
  user_id: string;
  session_id: string;
  request_id: string;
  status: string;
  intent_hash: string | null;
  raw_json: string;
  final_json: string;
  result_json: string;
  intent_json: string | null;
  report_json: string | null;
  created_at: number;
}

const COLUMNS =
  'id, user_id, session_id, request_id, status, intent_hash, raw_json, final_json, result_json, intent_json, report_json, created_at';

export interface SaveOrchestratorRunInput {
  /** What Orchestrator.run() returned. */
  readonly run: OrchestratorRun;
  /** The intent as passed to Orchestrator.run(). */
  readonly raw: unknown;
  /** The same trusted host context passed to Orchestrator.run(). */
  readonly context: HostContext;
  readonly now?: number;
}

/**
 * Stores one finished run in orchestrator_runs. Call it after Orchestrator.run() returns; a run is written once and
 * never updated. Returns the row id (the run's runId).
 */
export function saveOrchestratorRun(input: SaveOrchestratorRunInput): string {
  const { run, raw, context } = input;
  const id = run.hostOnly.runId;
  execute(
    `INSERT INTO orchestrator_runs (${COLUMNS})
     VALUES (@id, @userId, @sessionId, @requestId, @status, @intentHash, @raw, @final, @result, @intent, @report, @createdAt)`,
    {
      id,
      userId: context.userId,
      sessionId: context.sessionId,
      requestId: run.result.requestId,
      status: run.result.status,
      intentHash: run.hostOnly.fullIntentHash ?? null,
      raw: toJsonString(raw),
      final: toJsonString(run.hostOnly),
      result: toJsonString(run.result),
      intent: run.hostOnly.resolvedIntent === undefined ? null : toJsonString(run.hostOnly.resolvedIntent),
      report: finalReport(run) === undefined ? null : toJsonString(finalReport(run)),
      createdAt: input.now ?? Date.now(),
    },
  );
  return id;
}

export function getOrchestratorRun(id: string): OrchestratorRunRecord | undefined {
  const row = queryOne<Row>(`SELECT ${COLUMNS} FROM orchestrator_runs WHERE id = ?`, [id]);
  return row ? toRecord(row) : undefined;
}

/** A user's runs, newest first. */
export function listOrchestratorRunsForUser(userId: string, limit = 50): OrchestratorRunRecord[] {
  const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 500) : 50;
  return query<Row>(
    `SELECT ${COLUMNS} FROM orchestrator_runs WHERE user_id = ? ORDER BY created_at DESC, id LIMIT ?`,
    [userId, safeLimit],
  ).map(toRecord);
}

/** The last report the simulator returned in this run (covers steps 1..N). */
function finalReport(run: OrchestratorRun): SimulationReport | undefined {
  return run.hostOnly.steps.findLast((step) => step.report !== undefined)?.report;
}

function toRecord(row: Row): OrchestratorRunRecord {
  return {
    id: row.id,
    userId: row.user_id,
    sessionId: row.session_id,
    requestId: row.request_id,
    status: row.status as OrchestratorResult['status'],
    intentHash: row.intent_hash,
    raw: fromJsonString(row.raw_json),
    final: fromJsonString<StoredHostRecord>(row.final_json),
    result: fromJsonString<OrchestratorResult>(row.result_json),
    intent: row.intent_json === null ? null : fromJsonString<ExecutionIntent>(row.intent_json),
    report: row.report_json === null ? null : fromJsonString<SimulationReport>(row.report_json),
    createdAt: row.created_at,
  };
}
