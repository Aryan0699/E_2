// local-sqlite-store.ts
// StateStore on a plain local SQLite file (better-sqlite3, synchronous).
// Formats follow the core DB conventions: JSON as TEXT, times as INTEGER epoch ms,
// no float amounts (amounts stay inside text as integer strings).

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import type {
  ChatMessage,
  Clarification,
  MessageRole,
  Plan,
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

// Same columns as core migration 6 (agent_runs_clarification).
const RUNS_COLUMNS = `
  id                  TEXT PRIMARY KEY,
  session_id          TEXT NOT NULL REFERENCES agent_sessions(id),
  user_message        TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('running','waiting','completed','failed','cancelled','expired')),
  plan_json           TEXT,
  final_answer        TEXT,
  error               TEXT,
  started_at          INTEGER NOT NULL,
  finished_at         INTEGER,
  pending_kind        TEXT CHECK (pending_kind IS NULL OR pending_kind IN ('planner_question','executor_question')),
  pending_step_id     TEXT,
  pending_question    TEXT,
  waiting_since       INTEGER,
  questions_asked     INTEGER NOT NULL DEFAULT 0,
  reask_count         INTEGER NOT NULL DEFAULT 0,
  clarifications_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(clarifications_json))
`;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_sessions (
  id          TEXT PRIMARY KEY,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS agent_messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id  TEXT NOT NULL REFERENCES agent_sessions(id),
  run_id      TEXT REFERENCES agent_runs(id),
  role        TEXT NOT NULL CHECK (role IN ('user','assistant')),
  content     TEXT NOT NULL,
  created_at  INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS agent_messages_session ON agent_messages(session_id, id);

CREATE TABLE IF NOT EXISTS agent_runs (${RUNS_COLUMNS}) STRICT;
CREATE INDEX IF NOT EXISTS agent_runs_session ON agent_runs(session_id, started_at);

CREATE TABLE IF NOT EXISTS agent_steps (
  run_id               TEXT NOT NULL REFERENCES agent_runs(id),
  step_id              TEXT NOT NULL,
  position             INTEGER NOT NULL,
  task                 TEXT NOT NULL,
  depends_on_json      TEXT NOT NULL,
  expected_output      TEXT NOT NULL,
  status               TEXT NOT NULL CHECK (status IN ('pending','success','failed','skipped')),
  output               TEXT,
  error                TEXT,
  started_at           INTEGER,
  finished_at          INTEGER,
  PRIMARY KEY (run_id, step_id)
) STRICT;
`;

export class LocalSqliteStore implements StateStore {
  private readonly db: Database.Database;

  constructor(filePath: string) {
    if (filePath !== ":memory:") fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
    this.db = new Database(filePath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 50000");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(SCHEMA);
    this.upgradeOldRunsTable();
  }

  // A data/agent.db created before clarification support has the old agent_runs.
  // SQLite can't change its CHECK, so rebuild it (the standard way: foreign keys
  // off, outside a transaction, then copy/drop/rename inside one, then re-check).
  private upgradeOldRunsTable(): void {
    const cols = this.db.prepare(`SELECT name FROM pragma_table_info('agent_runs')`).all() as { name: string }[];
    if (cols.some((c) => c.name === "questions_asked")) return;
    this.db.pragma("foreign_keys = OFF");
    try {
      this.db.transaction(() => {
        this.db.exec(`
          CREATE TABLE agent_runs_new (${RUNS_COLUMNS}) STRICT;
          INSERT INTO agent_runs_new (id, session_id, user_message, status, plan_json, final_answer, error, started_at, finished_at)
            SELECT id, session_id, user_message, status, plan_json, final_answer, error, started_at, finished_at FROM agent_runs;
          DROP TABLE agent_runs;
          ALTER TABLE agent_runs_new RENAME TO agent_runs;
          CREATE INDEX agent_runs_session ON agent_runs(session_id, started_at);
        `);
        const broken = this.db.pragma("foreign_key_check") as unknown[];
        if (broken.length) throw new Error(`agent_runs upgrade broke ${broken.length} foreign key(s)`);
      })();
    } finally {
      this.db.pragma("foreign_keys = ON");
    }
    console.error("[store] upgraded local agent_runs table for clarification support");
  }

  ensureSession(sessionId: string): void {
    const now = Date.now();
    this.db
      .prepare(`INSERT INTO agent_sessions (id, created_at, updated_at) VALUES (?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET updated_at = excluded.updated_at`)
      .run(sessionId, now, now);
  }

  appendMessage(sessionId: string, role: MessageRole, content: string, runId?: string): void {
    this.db
      .prepare(`INSERT INTO agent_messages (session_id, run_id, role, content, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(sessionId, runId ?? null, role, content, Date.now());
  }

  loadRecentMessages(sessionId: string, limit: number): ChatMessage[] {
    if (limit <= 0) return [];
    const rows = this.db
      .prepare(`SELECT role, content, created_at FROM agent_messages WHERE session_id = ? ORDER BY id DESC LIMIT ?`)
      .all(sessionId, limit) as { role: MessageRole; content: string; created_at: number }[];
    return rows.reverse().map((r) => ({ role: r.role, content: r.content, createdAt: r.created_at }));
  }

  createRun(sessionId: string, userMessage: string): string {
    const id = randomUUID();
    this.db
      .prepare(`INSERT INTO agent_runs (id, session_id, user_message, status, started_at) VALUES (?, ?, ?, 'running', ?)`)
      .run(id, sessionId, userMessage, Date.now());
    return id;
  }

  savePlan(runId: string, plan: Plan): void {
    const insertStep = this.db.prepare(
      `INSERT INTO agent_steps (run_id, step_id, position, task, depends_on_json, expected_output, status)
       VALUES (?, ?, ?, ?, ?, ?, 'pending')`
    );
    this.db.transaction(() => {
      this.db.prepare(`UPDATE agent_runs SET plan_json = ? WHERE id = ?`).run(JSON.stringify(plan), runId);
      plan.steps.forEach((s, i) =>
        insertStep.run(runId, s.id, i, s.task, JSON.stringify(s.depends_on), s.expected_output)
      );
    })();
  }

  saveStepResult(runId: string, stepId: string, r: StepResult, startedAt: number, finishedAt: number): void {
    this.db
      .prepare(`UPDATE agent_steps SET status = ?, output = ?, error = ?, started_at = ?, finished_at = ?
                WHERE run_id = ? AND step_id = ?`)
      .run(r.status, r.output, r.error, startedAt, finishedAt, runId, stepId);
  }

  finishRun(runId: string, status: RunStatus, finalAnswer: string | null, error: string | null): void {
    this.db.transaction(() => {
      this.db
        .prepare(`UPDATE agent_runs SET status = ?, final_answer = ?, error = ?, finished_at = ? WHERE id = ?`)
        .run(status, finalAnswer, error, Date.now(), runId);
      // Steps never reached (after a failure) are marked skipped.
      this.db.prepare(`UPDATE agent_steps SET status = 'skipped' WHERE run_id = ? AND status = 'pending'`).run(runId);
    })();
  }

  getWaitingRun(sessionId: string): WaitingRun | null {
    const row = this.db.prepare(SELECT_WAITING_RUN).get(sessionId) as WaitingRunRow | undefined;
    if (!row) return null;
    const steps = this.db.prepare(SELECT_COMPLETED_STEPS).all(row.id) as StepRow[];
    return toWaitingRun(row, steps);
  }

  claimWaitingRun(runId: string): boolean {
    return this.db.prepare(CLAIM_WAITING_RUN).run(runId).changes === 1;
  }

  setWaiting(runId: string, wait: WaitState): void {
    this.db.prepare(SET_WAITING).run(setWaitingParams(runId, wait));
  }

  saveClarifications(runId: string, clarifications: Clarification[]): void {
    this.db.prepare(SAVE_CLARIFICATIONS).run(encodeClarifications(clarifications), runId);
  }

  close(): void {
    this.db.close();
  }
}
