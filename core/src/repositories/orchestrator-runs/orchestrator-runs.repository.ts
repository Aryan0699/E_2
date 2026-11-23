import { execute, query, queryOne } from '../../db/index.js';
import type {
  HostContext,
  HostOnlyRecord,
  OrchestratorResult,
  OrchestratorRun,
} from '../../orchestrator/index.js';
import type { ExecutionIntent, SimulationReport } from '../../simulator/index.js';
import { fromJsonString, toJsonString } from './run-json.js';

/** One stored run; result, intent, and report are read from final_json. */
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
  /** The LLM-facing result extracted from final_json. */
  readonly result: OrchestratorResult;
  /** The resolved request extracted from final_json; null if resolution failed. Private. */
  readonly intent: ExecutionIntent | null;
  /**
   * The last report in final_json, covering steps 1..N.
   * Null if nothing was simulated. Private.
   */
  readonly report: SimulationReport | null;
  /** Unix milliseconds. */
  readonly createdAt: number;
}

export type StoredHostRecord = Omit<HostOnlyRecord, 'error'> & {
  /** The final run status is stored alongside the detailed step records. */
  readonly result: OrchestratorResult;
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
  created_at: number;
}

const COLUMNS =
  'id, user_id, session_id, request_id, status, intent_hash, raw_json, final_json, created_at';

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
 * Stores one finished run in simulation_results (formerly orchestrator_runs). Call it after Orchestrator.run() returns; a run is written once and
 * never updated. Returns the row id (the run's runId).
 */
export function saveOrchestratorRun(input: SaveOrchestratorRunInput): string {
  const { run, raw, context } = input;
  const id = run.hostOnly.runId;
  execute(
    `INSERT INTO simulation_results (${COLUMNS})
     VALUES (@id, @userId, @sessionId, @requestId, @status, @intentHash, @raw, @final, @createdAt)`,
    {
      id,
      userId: context.userId,
      sessionId: context.sessionId,
      requestId: run.result.requestId,
      status: run.result.status,
      intentHash: run.hostOnly.fullIntentHash ?? null,
      raw: toJsonString(raw),
      final: toJsonString({ ...run.hostOnly, result: run.result }),
      createdAt: input.now ?? Date.now(),
    },
  );
  return id;
}

export const saveSimulationResult = saveOrchestratorRun;

export function getOrchestratorRun(id: string): OrchestratorRunRecord | undefined {
  const row = queryOne<Row>(`SELECT ${COLUMNS} FROM simulation_results WHERE id = ?`, [id]);
  return row ? toRecord(row) : undefined;
}

export const getSimulationResult = getOrchestratorRun;

/** A user's runs, newest first. */
export function listOrchestratorRunsForUser(userId: string, limit = 50): OrchestratorRunRecord[] {
  const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 500) : 50;
  return query<Row>(
    `SELECT ${COLUMNS} FROM simulation_results WHERE user_id = ? ORDER BY created_at DESC, id LIMIT ?`,
    [userId, safeLimit],
  ).map(toRecord);
}

export const listSimulationResultsForUser = listOrchestratorRunsForUser;

function toRecord(row: Row): OrchestratorRunRecord {
  const final = fromJsonString<StoredHostRecord>(row.final_json);
  return {
    id: row.id,
    userId: row.user_id,
    sessionId: row.session_id,
    requestId: row.request_id,
    status: row.status as OrchestratorResult['status'],
    intentHash: row.intent_hash,
    raw: fromJsonString(row.raw_json),
    final,
    result: final.result,
    intent: final.resolvedIntent ?? null,
    report: final.steps.findLast((step) => step.report !== undefined)?.report ?? null,
    createdAt: row.created_at,
  };
}
