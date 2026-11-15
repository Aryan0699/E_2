// local-sqlite-store.ts
// StateStore on a plain local SQLite file (better-sqlite3, synchronous).
// Formats follow the core DB conventions: JSON as TEXT, times as INTEGER epoch ms,
// no float amounts (amounts stay inside text as integer strings).

import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import type { ChatMessage, MessageRole, Plan, RunStatus, StateStore, StepResult } from "../ports/state-store.js";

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

CREATE TABLE IF NOT EXISTS agent_runs (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES agent_sessions(id),
  user_message  TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('running','completed','failed')),
  plan_json     TEXT,
  final_answer  TEXT,
  error         TEXT,
  started_at    INTEGER NOT NULL,
  finished_at   INTEGER
) STRICT;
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
    this.db.pragma("busy_timeout = 5000");
    this.db.pragma("foreign_keys = ON");
    this.db.exec(SCHEMA);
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

  close(): void {
    this.db.close();
  }
}
