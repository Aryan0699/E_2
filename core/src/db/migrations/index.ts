import type { Migration } from '../migrations.js';

/**
 * Schema of the application database (core/data/app.db). Applied automatically
 * the first time getDb() is called in a process.
 *
 * To add a table: append an entry with the next version number. Never edit or
 * reorder an entry that has already run anywhere; write a new migration instead.
 *
 * Example:
 *
 *   {
 *     version: 1,
 *     name: 'create_tool_calls',
 *     up: (db) => db.exec(`
 *       CREATE TABLE tool_calls (
 *         id          INTEGER PRIMARY KEY,
 *         run_id      TEXT    NOT NULL,
 *         tool        TEXT    NOT NULL,
 *         input_json  TEXT    NOT NULL,
 *         output_json TEXT,
 *         status      TEXT    NOT NULL CHECK (status IN ('ok', 'error')),
 *         created_at  INTEGER NOT NULL
 *       );
 *       CREATE INDEX tool_calls_run_id ON tool_calls(run_id);
 *     `),
 *   },
 */
export const APP_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'create_contract_references',
    up: (db) => db.exec(`
      CREATE TABLE contract_references (
        name       TEXT    PRIMARY KEY,
        address    TEXT    NOT NULL,
        created_at INTEGER NOT NULL
      );
    `),
  },
  {
    version: 2,
    name: 'create_calculator_references',
    up: (db) => db.exec(`
      CREATE TABLE calculator_references (
        name       TEXT    PRIMARY KEY,
        value      REAL    NOT NULL,
        created_at INTEGER NOT NULL
      );
    `),
  },
{
    version: 3,
    name: 'create_orchestrator_runs',
    // One row per orchestrator run, written once when the run ends. The database is encrypted (SQLCipher), so the
    // JSON columns may hold the user's real addresses and amounts; they are never shown to the model.
    up: (db) => db.exec(`
      CREATE TABLE orchestrator_runs (
        id          TEXT    PRIMARY KEY,                -- the run's runId (also in its trace logs)
        user_id     TEXT    NOT NULL,
        session_id  TEXT    NOT NULL,
        request_id  TEXT    NOT NULL,
        status      TEXT    NOT NULL,                   -- result status, e.g. execution_succeeded
        intent_hash TEXT,                               -- full intent hash bound to approval; null if not reached
        raw_json    TEXT    NOT NULL CHECK (json_valid(raw_json)),     -- the intent as received (may hold references)
        final_json  TEXT    NOT NULL CHECK (json_valid(final_json)),   -- resolved intent, decisions, reports, approval, wallet
        result_json TEXT    NOT NULL CHECK (json_valid(result_json)),  -- the LLM-facing result
        created_at  INTEGER NOT NULL                    -- unix milliseconds
      );
      CREATE INDEX orchestrator_runs_user ON orchestrator_runs(user_id, created_at DESC);
      CREATE INDEX orchestrator_runs_request ON orchestrator_runs(request_id);
    `),
  },
  {
    version: 4,
    name: 'add_orchestrator_runs_intent_and_report',
    // intent_json: the resolved request, in ExecutionIntent format (null if resolution failed).
    // report_json: the final simulation report, in SimulationReport format: the report of the last simulated step,
    //              covering steps 1..N (the whole intent when every step passed); null if nothing was simulated.
    up: (db) => db.exec(`
      ALTER TABLE orchestrator_runs
        ADD COLUMN intent_json TEXT CHECK (intent_json IS NULL OR json_valid(intent_json));
      ALTER TABLE orchestrator_runs
        ADD COLUMN report_json TEXT CHECK (report_json IS NULL OR json_valid(report_json));
    `),
  },

  {
    // Owned by agents/openai-sdk (CoreDbStateStore). Conversation memory and run state
    // for the planner-executor loop. Only user prompts and final answers go into
    // agent_messages; tool outputs stay in agent_steps.
    version: 5,
    name: 'create_agent_tables',
    up: (db) => db.exec(`
      CREATE TABLE agent_sessions (
        id         TEXT    PRIMARY KEY,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE agent_runs (
        id           TEXT    PRIMARY KEY,
        session_id   TEXT    NOT NULL REFERENCES agent_sessions(id),
        user_message TEXT    NOT NULL,
        status       TEXT    NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
        plan_json    TEXT,
        final_answer TEXT,
        error        TEXT,
        started_at   INTEGER NOT NULL,
        finished_at  INTEGER
      );
      CREATE INDEX agent_runs_session ON agent_runs(session_id, started_at);

      CREATE TABLE agent_messages (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT    NOT NULL REFERENCES agent_sessions(id),
        run_id     TEXT    REFERENCES agent_runs(id),
        role       TEXT    NOT NULL CHECK (role IN ('user', 'assistant')),
        content    TEXT    NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX agent_messages_session ON agent_messages(session_id, id);

      CREATE TABLE agent_steps (
        run_id          TEXT    NOT NULL REFERENCES agent_runs(id),
        step_id         TEXT    NOT NULL,
        position        INTEGER NOT NULL,
        task            TEXT    NOT NULL,
        depends_on_json TEXT    NOT NULL,
        expected_output TEXT    NOT NULL,
        status          TEXT    NOT NULL CHECK (status IN ('pending', 'success', 'failed', 'skipped')),
        output          TEXT,
        error           TEXT,
        started_at      INTEGER,
        finished_at     INTEGER,
        PRIMARY KEY (run_id, step_id)
      );
    `),
  },
  {
    // Owned by agents/openai-sdk. Lets a run pause to ask the user a question
    // (status 'waiting') and adds the 'cancelled' / 'expired' outcomes.
    //
    // SQLite cannot change a CHECK constraint, so agent_runs is rebuilt. It has child
    // tables (agent_messages, agent_steps) and migrations run with foreign_keys=ON inside
    // a transaction, where the usual "drop and rename" fails. So: rename the old table
    // aside (children follow the rename), create the new agent_runs, rebuild both
    // children so they point at it, then drop the old table once nothing references it.
    version: 6,
    name: 'agent_runs_clarification',
    up: (db) => db.exec(`
      ALTER TABLE agent_runs RENAME TO agent_runs_v5;
      DROP INDEX agent_runs_session;

      CREATE TABLE agent_runs (
        id                  TEXT    PRIMARY KEY,
        session_id          TEXT    NOT NULL REFERENCES agent_sessions(id),
        user_message        TEXT    NOT NULL,
        status              TEXT    NOT NULL CHECK (status IN
                              ('running', 'waiting', 'completed', 'failed', 'cancelled', 'expired')),
        plan_json           TEXT,
        final_answer        TEXT,
        error               TEXT,
        started_at          INTEGER NOT NULL,
        finished_at         INTEGER,
        -- set while status = 'waiting'
        pending_kind        TEXT    CHECK (pending_kind IS NULL OR pending_kind IN ('planner_question', 'executor_question')),
        pending_step_id     TEXT,
        pending_question    TEXT,
        waiting_since       INTEGER,
        -- caps: distinct questions in this run / re-asks of the current question
        questions_asked     INTEGER NOT NULL DEFAULT 0,
        reask_count         INTEGER NOT NULL DEFAULT 0,
        -- answered questions: [{ kind, step_id, question, answer }]
        clarifications_json TEXT    NOT NULL DEFAULT '[]' CHECK (json_valid(clarifications_json))
      );
      INSERT INTO agent_runs (id, session_id, user_message, status, plan_json, final_answer, error, started_at, finished_at)
        SELECT id, session_id, user_message, status, plan_json, final_answer, error, started_at, finished_at
        FROM agent_runs_v5;
      CREATE INDEX agent_runs_session ON agent_runs(session_id, started_at);

      CREATE TABLE agent_messages_new (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT    NOT NULL REFERENCES agent_sessions(id),
        run_id     TEXT    REFERENCES agent_runs(id),
        role       TEXT    NOT NULL CHECK (role IN ('user', 'assistant')),
        content    TEXT    NOT NULL,
        created_at INTEGER NOT NULL
      );
      INSERT INTO agent_messages_new (id, session_id, run_id, role, content, created_at)
        SELECT id, session_id, run_id, role, content, created_at FROM agent_messages;
      DROP TABLE agent_messages;
      ALTER TABLE agent_messages_new RENAME TO agent_messages;
      CREATE INDEX agent_messages_session ON agent_messages(session_id, id);

      CREATE TABLE agent_steps_new (
        run_id          TEXT    NOT NULL REFERENCES agent_runs(id),
        step_id         TEXT    NOT NULL,
        position        INTEGER NOT NULL,
        task            TEXT    NOT NULL,
        depends_on_json TEXT    NOT NULL,
        expected_output TEXT    NOT NULL,
        status          TEXT    NOT NULL CHECK (status IN ('pending', 'success', 'failed', 'skipped')),
        output          TEXT,
        error           TEXT,
        started_at      INTEGER,
        finished_at     INTEGER,
        PRIMARY KEY (run_id, step_id)
      );
      INSERT INTO agent_steps_new SELECT
        run_id, step_id, position, task, depends_on_json, expected_output, status, output, error, started_at, finished_at
        FROM agent_steps;
      DROP TABLE agent_steps;
      ALTER TABLE agent_steps_new RENAME TO agent_steps;

      DROP TABLE agent_runs_v5;
    `),
  },
];
