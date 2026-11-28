// core-db-store.ts
// StateStore on core's encrypted application database (core/data/app.db), through
// the helpers documented in core/src/db/README. Tables come from core migrations 5
// (create_agent_tables) and 6 (agent_runs_clarification). This is the ONLY file in the agent that imports core's DB code.
//
// - Uses only query / queryOne / execute / transaction. Never getDb(): the raw
//   connection is not needed and would allow things like PRAGMA rekey.
// - The key comes from the OS keyring inside core; this file never sees it.
// - Synchronous, like the helpers. The orchestrator does LLM/MCP calls first, then writes.

import fs from "node:fs";
import path from "node:path";
import { parseEnv } from "node:util";
import { randomUUID } from "node:crypto";
import {
  initDatabase,
  closeDatabase,
  query,
  queryOne,
  execute,
  transaction,
} from "../../../../core/src/db/index.js";
import { loadConfig as loadCoreConfig } from "../../../../core/src/config/env.js";
import { createLogger } from "../../../../core/src/logger/logger.js";
import type { KeyProvider } from "../../../../core/src/connectors/sqlcipher/index.js";
import type {
  ChatMessage,
  Clarification,
  MessageRole,
  Plan,
  RunMeta,
  RunStatus,
  StateStore,
  StepResult,
  WaitState,
  WaitingRun,
} from "../ports/state-store.js";
import {
  CLAIM_WAITING_RUN,
  SAVE_CLARIFICATIONS,
  SELECT_COMPLETED_STEPS,
  SELECT_WAITING_RUN,
  SET_WAITING,
  encodeClarifications,
  setWaitingParams,
  toWaitingRun,
  type StepRow,
  type WaitingRunRow,
} from "./agent-runs-sql.js";

export interface CoreDbStateStoreOptions {
  /** Path to core/. Its .env is read so the agent opens exactly the DB the MCP server opens. */
  coreRoot: string;
  /** Tests only: a different DB file and an in-memory key instead of the OS keyring. */
  testOverrides?: { dbPath: string; keyProvider: KeyProvider };
  /**
   * true (CLI, default): this store opens the DB and closes it in close().
   * false (inside core's HTTP server): the server already opened the shared connection and
   * closes it last at shutdown; this store must neither open nor close it.
   */
  ownsDatabase?: boolean;
}

const REQUIRED_MIGRATIONS = ["create_agent_tables", "agent_runs_clarification", "agent_chat_ownership"];

export class CoreDbStateStore implements StateStore {
  readonly #ownsDatabase: boolean;

  constructor(opts: CoreDbStateStoreOptions) {
    this.#ownsDatabase = opts.ownsDatabase ?? true;
    if (this.#ownsDatabase) this.#open(opts);
    const placeholders = REQUIRED_MIGRATIONS.map(() => "?").join(", ");
    const v = queryOne<{ n: number }>(`SELECT count(*) AS n FROM schema_migrations WHERE name IN (${placeholders})`, REQUIRED_MIGRATIONS);
    if (v?.n !== REQUIRED_MIGRATIONS.length) {
      throw new Error(`core DB is missing agent migrations (${REQUIRED_MIGRATIONS.join(", ")})`);
    }
  }

  #open(opts: CoreDbStateStoreOptions): void {
    // Build core's config from core/.env (not from this process's env, which holds the
    // LLM key and agent settings). Same APP_DB_PATH / keyring service as the MCP server.
    const envFile = path.join(opts.coreRoot, ".env");
    const coreEnv = fs.existsSync(envFile) ? parseEnv(fs.readFileSync(envFile, "utf8")) : {};
    if (opts.testOverrides) coreEnv.APP_DB_PATH = opts.testOverrides.dbPath;
    const config = loadCoreConfig(coreEnv);

    // Opens (creating if needed) the encrypted DB and applies pending migrations, incl. 5 and 6.
    initDatabase({
      config,
      logger: createLogger(config.log, { service: "agent" }),
      ...(opts.testOverrides ? { keyProvider: opts.testOverrides.keyProvider } : {}),
    });

    console.error(`[store] core-db ${config.appDb.path}`);
  }

  ensureSession(sessionId: string): void {
    const now = Date.now();
    execute(
      `INSERT INTO agent_sessions (id, created_at, updated_at) VALUES (@id, @now, @now)
       ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at`,
      { id: sessionId, now }
    );
  }

  appendMessage(sessionId: string, role: MessageRole, content: string, runId?: string, turnId?: string): void {
    execute(
      `INSERT INTO agent_messages (session_id, run_id, role, content, created_at, turn_id)
       VALUES (@sessionId, @runId, @role, @content, @now, @turnId)`,
      { sessionId, runId: runId ?? null, role, content, now: Date.now(), turnId: turnId ?? null }
    );
  }

  loadRecentMessages(sessionId: string, limit: number): ChatMessage[] {
    if (limit <= 0) return [];
    const rows = query<{ role: MessageRole; content: string; created_at: number; turn_id: string | null }>(
      `SELECT role, content, created_at, turn_id FROM agent_messages
       WHERE session_id = ? ORDER BY id DESC LIMIT ?`,
      [sessionId, limit]
    );
    return rows.reverse().map((r) => ({ role: r.role, content: r.content, createdAt: r.created_at, ...(r.turn_id ? { turnId: r.turn_id } : {}) }));
  }

  createRun(sessionId: string, userMessage: string, meta?: RunMeta): string {
    const id = randomUUID();
    execute(
      `INSERT INTO agent_runs (id, session_id, user_message, status, started_at, firewall_verdict, firewall_trace_id)
       VALUES (?, ?, ?, 'running', ?, ?, ?)`,
      [id, sessionId, userMessage, Date.now(), meta?.firewallVerdict ?? null, meta?.firewallTraceId ?? null]
    );
    return id;
  }

  savePlan(runId: string, plan: Plan): void {
    transaction(() => {
      execute(`UPDATE agent_runs SET plan_json = ? WHERE id = ?`, [JSON.stringify(plan), runId]);
      plan.steps.forEach((s, i) =>
        execute(
          `INSERT INTO agent_steps (run_id, step_id, position, task, depends_on_json, expected_output, status)
           VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
          [runId, s.id, i, s.task, JSON.stringify(s.depends_on), s.expected_output]
        )
      );
    });
  }

  saveStepResult(runId: string, stepId: string, r: StepResult, startedAt: number, finishedAt: number): void {
    execute(
      `UPDATE agent_steps SET status = ?, output = ?, error = ?, started_at = ?, finished_at = ?
       WHERE run_id = ? AND step_id = ?`,
      [r.status, r.output, r.error, startedAt, finishedAt, runId, stepId]
    );
  }

  finishRun(runId: string, status: RunStatus, finalAnswer: string | null, error: string | null): void {
    transaction(() => {
      execute(
        `UPDATE agent_runs SET status = ?, final_answer = ?, error = ?, finished_at = ? WHERE id = ?`,
        [status, finalAnswer, error, Date.now(), runId]
      );
      // Steps never reached (after a failure) are marked skipped.
      execute(`UPDATE agent_steps SET status = 'skipped' WHERE run_id = ? AND status = 'pending'`, [runId]);
    });
  }

  getWaitingRun(sessionId: string): WaitingRun | null {
    const row = queryOne<WaitingRunRow>(SELECT_WAITING_RUN, [sessionId]);
    if (!row) return null;
    return toWaitingRun(row, query<StepRow>(SELECT_COMPLETED_STEPS, [row.id]));
  }

  claimWaitingRun(runId: string): boolean {
    return execute(CLAIM_WAITING_RUN, [runId]).changes === 1;
  }

  setWaiting(runId: string, wait: WaitState): void {
    execute(SET_WAITING, setWaitingParams(runId, wait));
  }

  saveClarifications(runId: string, clarifications: Clarification[]): void {
    execute(SAVE_CLARIFICATIONS, [encodeClarifications(clarifications), runId]);
  }

  close(): void {
    if (this.#ownsDatabase) closeDatabase();
  }
}
