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
    // From the tools branch, where it was v5; renumbered after agentic_loop's v5 when merged.
    version: 6,
    name: 'keep_only_raw_and_final_run_json',
    up: (db) => db.exec(`
      UPDATE orchestrator_runs
      SET final_json = json_insert(final_json, '$.result', json(result_json));
      ALTER TABLE orchestrator_runs DROP COLUMN result_json;
      ALTER TABLE orchestrator_runs DROP COLUMN intent_json;
      ALTER TABLE orchestrator_runs DROP COLUMN report_json;
    `),
  },
  {
    version: 7,
    name: 'create_tool_aborts',
    // One row per MCP tool call that ended because the client cancelled it (or the connection closed). Written
    // once, never updated. Tool arguments are deliberately not stored: they can hold addresses and amounts.
    up: (db) => db.exec(`
      CREATE TABLE tool_aborts (
        id          INTEGER PRIMARY KEY,
        tool        TEXT    NOT NULL,                   -- registered tool name, e.g. reference_calculator
        request_id  TEXT,                               -- the MCP JSON-RPC request id, if known
        reason      TEXT    CHECK (reason IS NULL OR length(reason) <= 200),  -- client-sent cancel reason, truncated
        duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),               -- how long the call ran before the abort
        aborted_at  INTEGER NOT NULL                    -- unix milliseconds
      );
      CREATE INDEX tool_aborts_tool ON tool_aborts(tool, aborted_at DESC);
      CREATE INDEX tool_aborts_aborted_at ON tool_aborts(aborted_at DESC);
    `),
  },
  {
    version: 8,
    name: 'create_execution_tickets',
    // One row per checked request handed to the user's wallet (prepare() → awaiting_signature). The id is the run's
    // runId, so it joins orchestrator_runs.id. Moved forward only by the user and by on-chain verification; the
    // status column changes by compare-and-set. requests_json holds real addresses and amounts (encrypted database).
    up: (db) => db.exec(`
      CREATE TABLE execution_tickets (
        id              TEXT    PRIMARY KEY,
        user_id         TEXT    NOT NULL,
        session_id      TEXT    NOT NULL,
        request_id      TEXT    NOT NULL,
        status          TEXT    NOT NULL CHECK (status IN (
                          'awaiting_approval', 'approved', 'executing', 'succeeded', 'failed', 'rejected', 'expired')),
        intent_hash     TEXT    NOT NULL,
        chain_id        INTEGER NOT NULL,
        account_type    TEXT    NOT NULL,
        account_address TEXT    NOT NULL,
        step_count      INTEGER NOT NULL CHECK (step_count BETWEEN 1 AND 10),
        executed_steps  INTEGER NOT NULL DEFAULT 0 CHECK (executed_steps BETWEEN 0 AND step_count),
        reason_code     TEXT,
        requests_json   TEXT    NOT NULL CHECK (json_valid(requests_json)),
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL,
        expires_at      INTEGER NOT NULL
      );
      CREATE INDEX execution_tickets_user ON execution_tickets(user_id, created_at DESC);
    `),
  },
  {
    version: 9,
    name: 'add_execution_ticket_steps',
    // simulated_block: the block the simulation forked from; a transaction mined at or before it is not one the user
    //                  sent for the ticket. Null for tickets stored before it was recorded (those cannot execute).
    // execution_ticket_steps: the transaction the user's wallet sent for each step and what the chain says about it.
    //                  A hash is used once across all tickets, so an old or someone else's transaction cannot be
    //                  presented as proof twice.
    up: (db) => db.exec(`
      ALTER TABLE execution_tickets ADD COLUMN simulated_block TEXT;
      CREATE TABLE execution_ticket_steps (
        ticket_id    TEXT    NOT NULL REFERENCES execution_tickets(id),
        step_index   INTEGER NOT NULL CHECK (step_index BETWEEN 1 AND 10),
        tx_hash      TEXT    NOT NULL UNIQUE,                -- lowercase; the replacement's hash if it was replaced
        status       TEXT    NOT NULL CHECK (status IN ('submitted', 'confirmed', 'reverted', 'mismatch')),
        block_number TEXT,
        nonce        INTEGER,
        reason_code  TEXT,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL,
        PRIMARY KEY (ticket_id, step_index)
      );
    `),
  },
  {
    version: 10,
    name: 'add_execution_ticket_simulation',
    // simulation_json: the per-step simulation summary the user reviews before approving (balance changes per step
    // and in total, gas, notices). Real amounts and token addresses: shown to the ticket's owner, never the model.
    up: (db) => db.exec(`
      ALTER TABLE execution_tickets
        ADD COLUMN simulation_json TEXT CHECK (simulation_json IS NULL OR json_valid(simulation_json));
    `),
  },
  {
    version: 11,
    name: 'add_execution_ticket_plan',
    // plan_json: how the ticket's steps relate to the proposal: originalStepCount, keptSteps (the proposal's number
    // of each ticket step) and droppedSteps (steps removed because they failed in simulation, with the reason).
    up: (db) => db.exec(`
      ALTER TABLE execution_tickets
        ADD COLUMN plan_json TEXT CHECK (plan_json IS NULL OR json_valid(plan_json));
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
    version: 12,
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
  {
    version: 13,
    name: 'read_ticket_json_from_run',
    // The orchestrator keeps exactly two JSON values per run (raw_json, final_json); a ticket keeps no copy of them.
    // Its transaction requests and plan are final_json.handoff, its simulation is final_json.simulation, joined on
    // execution_tickets.id = orchestrator_runs.id. Before dropping the copies, every existing ticket is made readable
    // that way: a ticket without a run row gets one, and a run without a handoff/simulation gets the ticket's.
    up: (db) => db.exec(`
      INSERT INTO orchestrator_runs (id, user_id, session_id, request_id, status, intent_hash, raw_json, final_json, created_at)
      SELECT t.id, t.user_id, t.session_id, t.request_id, 'awaiting_signature', t.intent_hash, 'null',
             json_object('runId', t.id, 'requestId', t.request_id, 'steps', json('[]')), t.created_at
        FROM execution_tickets t
       WHERE NOT EXISTS (SELECT 1 FROM orchestrator_runs r WHERE r.id = t.id);

      UPDATE orchestrator_runs
         SET final_json = (
               SELECT json_set(orchestrator_runs.final_json, '$.handoff', json_object(
                        'intentHash', t.intent_hash,
                        'chainId', t.chain_id,
                        'simulatedBlock', t.simulated_block,
                        'account', json_object('type', t.account_type, 'address', t.account_address),
                        'transactionRequests', json(t.requests_json),
                        'plan', json(t.plan_json)))
                 FROM execution_tickets t WHERE t.id = orchestrator_runs.id)
       WHERE id IN (SELECT id FROM execution_tickets)
         AND json_extract(final_json, '$.handoff.transactionRequests') IS NULL;

      UPDATE orchestrator_runs
         SET final_json = (
               SELECT json_set(orchestrator_runs.final_json, '$.simulation', json(t.simulation_json))
                 FROM execution_tickets t WHERE t.id = orchestrator_runs.id)
       WHERE id IN (SELECT id FROM execution_tickets WHERE simulation_json IS NOT NULL)
         AND json_type(final_json, '$.simulation') IS NULL;

      ALTER TABLE execution_tickets DROP COLUMN requests_json;
      ALTER TABLE execution_tickets DROP COLUMN simulation_json;
      ALTER TABLE execution_tickets DROP COLUMN plan_json;
    `),
  },
  {
    version: 14,
    name: 'create_execution_results',
    // One row per finished execution, written in the same transaction that moves its ticket into a final state
    // (succeeded, failed, rejected, expired) and never changed after. ticket_id is the execution id (= ticketId =
    // orchestrator_runs.id); status is the final status; result_json is the outcome: the ticket's final fields and,
    // per step, the transaction hash, block, nonce and what the chain said. Tickets already final are backfilled.
    up: (db) => db.exec(`
      CREATE TABLE execution_results (
        ticket_id   TEXT    PRIMARY KEY REFERENCES execution_tickets(id),
        status      TEXT    NOT NULL CHECK (status IN ('succeeded', 'failed', 'rejected', 'expired')),
        result_json TEXT    NOT NULL CHECK (json_valid(result_json)),
        created_at  INTEGER NOT NULL
      );
      CREATE INDEX execution_results_status ON execution_results(status, created_at DESC);

      INSERT INTO execution_results (ticket_id, status, result_json, created_at)
      SELECT t.id, t.status,
             json_object(
               'ticketId', t.id, 'requestId', t.request_id, 'status', t.status, 'reasonCode', t.reason_code,
               'chainId', t.chain_id, 'account', json_object('type', t.account_type, 'address', t.account_address),
               'intentHash', t.intent_hash, 'stepCount', t.step_count, 'executedSteps', t.executed_steps,
               -- json(): a subquery's result loses its JSON subtype and would be stored as a string
               'steps', json((SELECT json_group_array(json_object(
                                  'stepIndex', s.step_index, 'txHash', s.tx_hash, 'status', s.status,
                                  'blockNumber', s.block_number, 'nonce', s.nonce, 'reasonCode', s.reason_code))
                           FROM (SELECT * FROM execution_ticket_steps WHERE ticket_id = t.id ORDER BY step_index) s)),
               'createdAt', t.created_at, 'finishedAt', t.updated_at),
             t.updated_at
        FROM execution_tickets t
       WHERE t.status IN ('succeeded', 'failed', 'rejected', 'expired');
    `),
  },
  {
    version: 15,
    name: 'add_agent_sessions_user_id',
    // The owner of a chat (lowercase wallet address, same as execution_tickets.user_id), so only they can delete it.
    // Nullable: chats created before this column have no recorded owner, and the agent fills it for new chats.
    // A chat without an owner cannot be deleted through the API.
    up: (db) => db.exec(`
      ALTER TABLE agent_sessions ADD COLUMN user_id TEXT;
      CREATE INDEX agent_sessions_user ON agent_sessions(user_id);
    `),
  },
  {
    version: 16,
    name: 'create_user_policy_configs',
    up: (db) => db.exec(`
      CREATE TABLE user_policy_configs (
        user_id     TEXT    PRIMARY KEY,
        policy_json TEXT    NOT NULL CHECK (json_valid(policy_json)),
        updated_at  INTEGER NOT NULL
      );
    `),
  },
  {
    version: 17,
    name: 'scope_user_policies_to_wallets',
    up: (db) => db.exec(`
      CREATE TABLE user_policy_configs_new (
        user_id     TEXT    NOT NULL,
        wallet_id   TEXT    NOT NULL,
        policy_json TEXT    NOT NULL CHECK (json_valid(policy_json)),
        updated_at  INTEGER NOT NULL,
        PRIMARY KEY (user_id, wallet_id)
      );
      -- Before wallet linking, user_id was the lowercase wallet address.
      INSERT INTO user_policy_configs_new (user_id, wallet_id, policy_json, updated_at)
      SELECT user_id, lower(user_id), policy_json, updated_at FROM user_policy_configs;
      DROP TABLE user_policy_configs;
      ALTER TABLE user_policy_configs_new RENAME TO user_policy_configs;
    `),
  },
  {
    version: 18,
    name: 'create_across_wallet_policy_limits',
    up: (db) => db.exec(`
      CREATE TABLE user_across_wallet_limits (
        user_id     TEXT    PRIMARY KEY,
        limits_json TEXT    NOT NULL CHECK (json_valid(limits_json)),
        updated_at  INTEGER NOT NULL
      );
    `),
  },
  {
    version: 19,
    name: 'combine_user_and_wallet_policy_rows',
    // Preserve any user-wide settings saved before both policy scopes shared one table.
    up: (db) => db.exec(`
      INSERT INTO user_policy_configs (user_id, wallet_id, policy_json, updated_at)
      SELECT user_id, '*', limits_json, updated_at FROM user_across_wallet_limits WHERE 1
      ON CONFLICT(user_id, wallet_id) DO UPDATE
      SET policy_json = excluded.policy_json, updated_at = excluded.updated_at;
      DROP TABLE user_across_wallet_limits;
    `),
  },
  {
    version: 20,
    name: 'create_phonebook_contacts',
    // Per-user phonebook: contact name → address. Names are unique per user.
    up: (db) => db.exec(`
      CREATE TABLE phonebook_contacts (
        user_id    TEXT    NOT NULL,
        name       TEXT    NOT NULL,
        address    TEXT    NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, name)
      );
    `),
  },
  {
    version: 21,
    name: 'create_users',
    // Accounts have stable user IDs; each wallet is linked to exactly one account.
    up: (db) => db.exec(`
      CREATE TABLE users (
        user_id       TEXT    PRIMARY KEY,
        username      TEXT    NOT NULL UNIQUE,
        password_hash TEXT    NOT NULL,
        created_at    INTEGER NOT NULL
      );
      CREATE TABLE user_wallets (
        address    TEXT    PRIMARY KEY,
        user_id    TEXT    NOT NULL REFERENCES users(user_id),
        created_at INTEGER NOT NULL
      );
      CREATE INDEX user_wallets_user ON user_wallets(user_id);
    `),
  },
  {
    version: 22,
    name: 'agent_chat_ownership',
    up: (db) => db.exec(`
      ALTER TABLE agent_runs ADD COLUMN firewall_verdict TEXT
        CHECK (firewall_verdict IS NULL OR firewall_verdict IN ('ALLOW', 'SUSPICIOUS'));
      ALTER TABLE agent_runs ADD COLUMN firewall_trace_id TEXT;
    `),
  },
  {
    version: 23,
    name: 'create_phonebook_blocked',
    up: (db) => db.exec(`
      CREATE TABLE phonebook_blocked (
        user_id         TEXT NOT NULL,
        wallet_id       TEXT NOT NULL,
        blocked_address TEXT NOT NULL,
        name            TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (user_id, wallet_id, blocked_address)
      );
      CREATE INDEX phonebook_blocked_lookup ON phonebook_blocked(user_id, wallet_id);
    `),
  },
  {
    version: 24,
    name: 'refactor_execution_tables_and_simulation_results',
    up: (db) => db.exec(`
      -- 1. Rename orchestrator_runs to simulation_results
      ALTER TABLE orchestrator_runs RENAME TO simulation_results;

      -- 2. Create trxn_status table
      CREATE TABLE trxn_status (
        id                    TEXT    PRIMARY KEY,
        chain_id              INTEGER NOT NULL,
        to_address            TEXT    NOT NULL,
        value                 TEXT    NOT NULL,
        data                  TEXT,
        status                TEXT    NOT NULL CHECK (status IN ('prepared', 'submitted', 'confirmed', 'reverted', 'mismatch', 'failed')),
        tx_hash               TEXT    UNIQUE,
        gas_fee               TEXT,
        gas_used              INTEGER,
        block_number          TEXT,
        nonce                 INTEGER,
        reason_code           TEXT,
        asset_symbol          TEXT    DEFAULT 'ETH',
        balance_before        TEXT,
        balance_after         TEXT,
        amount_change         TEXT,
        balance_changes_json  TEXT    CHECK (balance_changes_json IS NULL OR json_valid(balance_changes_json)),
        created_at            INTEGER NOT NULL,
        updated_at            INTEGER NOT NULL
      );
      CREATE INDEX trxn_status_hash ON trxn_status(tx_hash);
      CREATE INDEX trxn_status_state ON trxn_status(status);

      -- 3. Create execution_trxn_reference table
      CREATE TABLE execution_trxn_reference (
        execution_id          TEXT    NOT NULL REFERENCES simulation_results(id) ON DELETE CASCADE,
        trxn_id               TEXT    NOT NULL REFERENCES trxn_status(id) ON DELETE CASCADE,
        step_index            INTEGER NOT NULL CHECK (step_index BETWEEN 1 AND 10),
        user_id               TEXT    NOT NULL,
        session_id            TEXT    NOT NULL,
        execution_status      TEXT    NOT NULL CHECK (execution_status IN ('awaiting_approval', 'approved', 'executing', 'succeeded', 'failed', 'rejected', 'expired')),
        step_count            INTEGER NOT NULL DEFAULT 1,
        executed_steps        INTEGER NOT NULL DEFAULT 0,
        reason_code           TEXT,
        expires_at            INTEGER NOT NULL,
        created_at            INTEGER NOT NULL,
        updated_at            INTEGER NOT NULL,
        PRIMARY KEY (execution_id, step_index)
      );
      CREATE INDEX execution_trxn_ref_user ON execution_trxn_reference(user_id, created_at DESC);
      CREATE INDEX execution_trxn_ref_exec ON execution_trxn_reference(execution_id);

      -- 4. Migrate any existing data from execution_ticket_steps & execution_tickets if they exist
      INSERT OR IGNORE INTO trxn_status (
        id, chain_id, to_address, value, data, status, tx_hash,
        gas_fee, gas_used, block_number, nonce, reason_code,
        asset_symbol, balance_before, balance_after, amount_change, balance_changes_json,
        created_at, updated_at
      )
      SELECT
        s.ticket_id || ':' || s.step_index,
        t.chain_id,
        t.account_address,
        '0',
        NULL,
        s.status,
        s.tx_hash,
        NULL,
        NULL,
        s.block_number,
        s.nonce,
        s.reason_code,
        'ETH',
        NULL,
        NULL,
        NULL,
        NULL,
        s.created_at,
        s.updated_at
      FROM execution_ticket_steps s
      JOIN execution_tickets t ON t.id = s.ticket_id;

      INSERT OR IGNORE INTO execution_trxn_reference (
        execution_id, trxn_id, step_index, user_id, session_id, execution_status,
        step_count, executed_steps, reason_code, expires_at, created_at, updated_at
      )
      SELECT
        s.ticket_id,
        s.ticket_id || ':' || s.step_index,
        s.step_index,
        t.user_id,
        t.session_id,
        t.status,
        t.step_count,
        t.executed_steps,
        t.reason_code,
        t.expires_at,
        s.created_at,
        s.updated_at
      FROM execution_ticket_steps s
      JOIN execution_tickets t ON t.id = s.ticket_id;

      -- 5. Drop the 3 replaced tables
      DROP TABLE IF EXISTS execution_results;
      DROP TABLE IF EXISTS execution_ticket_steps;
      DROP TABLE IF EXISTS execution_tickets;
    `),
  },
  {
    // Owned by reference_calculator. Scopes each calc_ result to the user and chat session
    // that created it, so a calc_ name from one session cannot be read from another.
    // Rows saved before this migration keep NULL and are no longer readable by the tool.
    version: 25,
    name: 'scope_calculator_references',
    up: (db) => db.exec(`
      ALTER TABLE calculator_references ADD COLUMN user_id TEXT;
      ALTER TABLE calculator_references ADD COLUMN session_id TEXT;
      CREATE INDEX calculator_references_scope ON calculator_references(user_id, session_id);
    `),
  },
  {
    version: 26,
    name: 'create_auth_sessions',
    up: (db) => db.exec(`
      CREATE TABLE auth_sessions (
        token        TEXT    PRIMARY KEY,
        session_id   TEXT    NOT NULL,
        user_id      TEXT    NOT NULL REFERENCES users(user_id),
        address      TEXT    NOT NULL,
        account_type TEXT    NOT NULL,
        chain_id     INTEGER NOT NULL,
        actor        TEXT    NOT NULL,
        expires_at   INTEGER NOT NULL,
        created_at   INTEGER NOT NULL
      );
      CREATE INDEX auth_sessions_user ON auth_sessions(user_id);
      CREATE INDEX auth_sessions_session_id ON auth_sessions(session_id);
      CREATE INDEX auth_sessions_expiry ON auth_sessions(expires_at);
    `),
  },
  {
    // reference_calculator results are now named <Placeholder_NumberN> from the vault's per-chat
    // number counter, so the same name exists in many chats. A name is unique per (user, chat)
    // only, like the vault's own placeholders: the global PRIMARY KEY on name becomes
    // UNIQUE (user_id, session_id, name). SQLite cannot change a key in place, so the table is
    // rebuilt; every row is kept (old calc_ rows and pre-v25 rows with NULL scope included).
    version: 27,
    name: 'calculator_references_unique_per_chat',
    up: (db) => db.exec(`
      CREATE TABLE calculator_references_new (
        name       TEXT    NOT NULL,
        value      REAL    NOT NULL,
        created_at INTEGER NOT NULL,
        user_id    TEXT,
        session_id TEXT,
        UNIQUE (user_id, session_id, name)
      );
      INSERT INTO calculator_references_new (name, value, created_at, user_id, session_id)
        SELECT name, value, created_at, user_id, session_id FROM calculator_references;
      DROP TABLE calculator_references;
      ALTER TABLE calculator_references_new RENAME TO calculator_references;
      CREATE INDEX calculator_references_scope ON calculator_references(user_id, session_id);
    `),
  },
  {
    version: 28,
    name: 'execution_ticket_snapshots',
    up: (db) => db.exec(`
      CREATE TABLE execution_ticket_snapshots (
        execution_id TEXT PRIMARY KEY REFERENCES simulation_results(id) ON DELETE CASCADE,
        snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json))
      );
    `),
  },
  {
    version: 29,
    name: 'name_policy_wallet_address',
    // wallet_id has always stored the lowercase wallet address. Preserve all
    // wallet policies and the '*' user-wide policy row while naming it accurately.
    up: (db) => db.exec(`
      ALTER TABLE user_policy_configs RENAME COLUMN wallet_id TO wallet_address;
    `),
  },
  {
    version: 30,
    name: 'drop_calculator_references',
    // Calculator number placeholders are now stored directly in the vault's placeholders table.
    up: (db) => db.exec(`
      DROP TABLE IF EXISTS calculator_references;
    `),
  },
  {
    version: 31,
    name: 'contract_references_chain_scoped',
    // Scope contract_references by chain_id. Legacy rows retain chain_id = NULL rather than being
    // blindly assigned to chain 1, and must be explicitly reassigned before chain-scoped lookup.
    up: (db) => db.exec(`
      CREATE TABLE contract_references_new (
        name       TEXT    NOT NULL,
        chain_id   INTEGER,
        address    TEXT    NOT NULL,
        created_at INTEGER NOT NULL
      );
      INSERT INTO contract_references_new (name, chain_id, address, created_at)
        SELECT name, NULL, address, created_at FROM contract_references;
      DROP TABLE contract_references;
      ALTER TABLE contract_references_new RENAME TO contract_references;
      CREATE UNIQUE INDEX contract_references_name_chain
        ON contract_references(name, COALESCE(chain_id, -1));
    `),
  },
  {
    version: 32,
    name: 'trxn_status_claiming',
    // Allow 'claiming' status on trxn_status for atomic pre-broadcast wallet claims.
    up: (db) => db.exec(`
      CREATE TABLE trxn_status_backup AS SELECT * FROM trxn_status;
      CREATE TABLE execution_trxn_ref_backup AS SELECT * FROM execution_trxn_reference;
      DROP TABLE execution_trxn_reference;
      DROP TABLE trxn_status;
      CREATE TABLE trxn_status (
        id                    TEXT    PRIMARY KEY,
        chain_id              INTEGER NOT NULL,
        to_address            TEXT    NOT NULL,
        value                 TEXT    NOT NULL,
        data                  TEXT,
        status                TEXT    NOT NULL CHECK (status IN ('prepared', 'claiming', 'submitted', 'confirmed', 'reverted', 'mismatch', 'failed')),
        tx_hash               TEXT    UNIQUE,
        gas_fee               TEXT,
        gas_used              INTEGER,
        block_number          TEXT,
        nonce                 INTEGER,
        reason_code           TEXT,
        asset_symbol          TEXT    DEFAULT 'ETH',
        balance_before        TEXT,
        balance_after         TEXT,
        amount_change         TEXT,
        balance_changes_json  TEXT    CHECK (balance_changes_json IS NULL OR json_valid(balance_changes_json)),
        created_at            INTEGER NOT NULL,
        updated_at            INTEGER NOT NULL
      );
      INSERT INTO trxn_status SELECT * FROM trxn_status_backup;
      CREATE INDEX trxn_status_hash ON trxn_status(tx_hash);
      CREATE INDEX trxn_status_state ON trxn_status(status);
      CREATE TABLE execution_trxn_reference (
        execution_id          TEXT    NOT NULL REFERENCES simulation_results(id) ON DELETE CASCADE,
        trxn_id               TEXT    NOT NULL REFERENCES trxn_status(id) ON DELETE CASCADE,
        step_index            INTEGER NOT NULL CHECK (step_index BETWEEN 1 AND 10),
        user_id               TEXT    NOT NULL,
        session_id            TEXT    NOT NULL,
        execution_status      TEXT    NOT NULL CHECK (execution_status IN ('awaiting_approval', 'approved', 'executing', 'succeeded', 'failed', 'rejected', 'expired')),
        step_count            INTEGER NOT NULL DEFAULT 1,
        executed_steps        INTEGER NOT NULL DEFAULT 0,
        reason_code           TEXT,
        expires_at            INTEGER NOT NULL,
        created_at            INTEGER NOT NULL,
        updated_at            INTEGER NOT NULL,
        PRIMARY KEY (execution_id, step_index)
      );
      INSERT INTO execution_trxn_reference SELECT * FROM execution_trxn_ref_backup;
      CREATE INDEX execution_trxn_ref_user ON execution_trxn_reference(user_id, created_at DESC);
      CREATE INDEX execution_trxn_ref_exec ON execution_trxn_reference(execution_id);
      DROP TABLE execution_trxn_ref_backup;
      DROP TABLE trxn_status_backup;
    `),
  },
  {
    version: 33,
    name: 'execution_step_attempt',
    // Rebuild the existing tables to extend the status CHECK and preserve reference rows.
    up: (db) => db.exec(`
      CREATE TABLE trxn_status_backup AS SELECT * FROM trxn_status;
      CREATE TABLE execution_trxn_ref_backup AS SELECT * FROM execution_trxn_reference;
      DROP TABLE execution_trxn_reference;
      DROP TABLE trxn_status;
      CREATE TABLE trxn_status (
        id                    TEXT    PRIMARY KEY,
        chain_id              INTEGER NOT NULL,
        to_address            TEXT    NOT NULL,
        value                 TEXT    NOT NULL,
        data                  TEXT,
        status                TEXT    NOT NULL CHECK (status IN ('prepared', 'claiming', 'signing', 'submitted', 'confirmed', 'reverted', 'mismatch', 'failed')),
        tx_hash               TEXT    UNIQUE,
        gas_fee               TEXT,
        gas_used              INTEGER,
        block_number          TEXT,
        nonce                 INTEGER,
        reason_code           TEXT,
        asset_symbol          TEXT    DEFAULT 'ETH',
        balance_before        TEXT,
        balance_after         TEXT,
        amount_change         TEXT,
        balance_changes_json  TEXT    CHECK (balance_changes_json IS NULL OR json_valid(balance_changes_json)),
        created_at            INTEGER NOT NULL,
        updated_at            INTEGER NOT NULL,
        attempt_id            TEXT
      );
      UPDATE trxn_status_backup SET status = 'signing' WHERE status = 'claiming';
      INSERT INTO trxn_status SELECT *, NULL FROM trxn_status_backup;
      CREATE INDEX trxn_status_hash ON trxn_status(tx_hash);
      CREATE INDEX trxn_status_state ON trxn_status(status);
      CREATE TABLE execution_trxn_reference (
        execution_id          TEXT    NOT NULL REFERENCES simulation_results(id) ON DELETE CASCADE,
        trxn_id               TEXT    NOT NULL REFERENCES trxn_status(id) ON DELETE CASCADE,
        step_index            INTEGER NOT NULL CHECK (step_index BETWEEN 1 AND 10),
        user_id               TEXT    NOT NULL,
        session_id            TEXT    NOT NULL,
        execution_status      TEXT    NOT NULL CHECK (execution_status IN ('awaiting_approval', 'approved', 'executing', 'succeeded', 'failed', 'rejected', 'expired')),
        step_count            INTEGER NOT NULL DEFAULT 1,
        executed_steps        INTEGER NOT NULL DEFAULT 0,
        reason_code           TEXT,
        expires_at            INTEGER NOT NULL,
        created_at            INTEGER NOT NULL,
        updated_at            INTEGER NOT NULL,
        PRIMARY KEY (execution_id, step_index)
      );
      INSERT INTO execution_trxn_reference SELECT * FROM execution_trxn_ref_backup;
      CREATE INDEX execution_trxn_ref_user ON execution_trxn_reference(user_id, created_at DESC);
      CREATE INDEX execution_trxn_ref_exec ON execution_trxn_reference(execution_id);
      DROP TABLE execution_trxn_ref_backup;
      DROP TABLE trxn_status_backup;
    `),
  },
  {
    // Autopay: a small server-held wallet that executes checked tickets without a wallet prompt. Keys are wrapped
    // under (master key + passphrase) and (master key + session token); these columns hold ciphertext only. Spending
    // is an append-only ledger; each ticket gets a result report. See src/autopay/. Never edit; add a new migration.
    version: 34,
    name: 'autopay',
    up: (db) => db.exec(`
      CREATE TABLE autopay_wallets (
        id              TEXT    PRIMARY KEY,
        user_id         TEXT    NOT NULL,
        chain_id        INTEGER NOT NULL,
        address         TEXT    NOT NULL UNIQUE CHECK (address = lower(address) AND length(address) = 42),
        enc_version     INTEGER NOT NULL,
        kek_id          TEXT    NOT NULL,
        kdf_json        TEXT    NOT NULL CHECK (json_valid(kdf_json)),
        wrap_salt       TEXT    NOT NULL,
        wrapped_dek     TEXT    NOT NULL,
        key_ciphertext  TEXT    NOT NULL,
        created_at      INTEGER NOT NULL,
        archived_at     INTEGER
      );
      CREATE UNIQUE INDEX autopay_wallets_live ON autopay_wallets(user_id, chain_id) WHERE archived_at IS NULL;

      -- id = SHA-256 of the session token. The token itself is never stored.
      CREATE TABLE autopay_sessions (
        id                TEXT    PRIMARY KEY CHECK (length(id) = 64),
        wallet_id         TEXT    NOT NULL REFERENCES autopay_wallets(id),
        user_id           TEXT    NOT NULL,
        wrap_salt         TEXT    NOT NULL,
        wrapped_dek       TEXT    NOT NULL,
        nonce_counter     INTEGER NOT NULL DEFAULT 0 CHECK (nonce_counter >= 0),
        budget_wei        TEXT    NOT NULL CHECK (budget_wei GLOB '[0-9]*'),
        spent_wei         TEXT    NOT NULL DEFAULT '0' CHECK (spent_wei GLOB '[0-9]*'),
        max_tx_wei        TEXT    NOT NULL CHECK (max_tx_wei GLOB '[0-9]*'),
        enabled_by_auth_session TEXT NOT NULL,
        created_at        INTEGER NOT NULL,
        expires_at        INTEGER NOT NULL,
        revoked_at        INTEGER,
        revoked_reason    TEXT
      );
      CREATE UNIQUE INDEX autopay_sessions_live ON autopay_sessions(wallet_id) WHERE revoked_at IS NULL;

      CREATE TABLE autopay_executions (
        ticket_id     TEXT    PRIMARY KEY,
        session_id    TEXT    NOT NULL REFERENCES autopay_sessions(id),
        user_id       TEXT    NOT NULL,
        counter       INTEGER NOT NULL,
        auth_mac      TEXT    NOT NULL,
        status        TEXT    NOT NULL CHECK (status IN ('claimed', 'sending', 'sent', 'succeeded', 'failed')),
        reason_code   TEXT,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL,
        UNIQUE (session_id, counter)
      );

      -- Every wei that moves against a budget: reserve (before sending), settle (actual minus reserved, once mined),
      -- release (reservation of a step never sent). spent_wei on the session always equals the sum of its rows.
      CREATE TABLE autopay_ledger (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id  TEXT    NOT NULL REFERENCES autopay_sessions(id),
        ticket_id   TEXT    NOT NULL,
        step_index  INTEGER NOT NULL,
        kind        TEXT    NOT NULL CHECK (kind IN ('reserve', 'settle', 'release')),
        amount_wei  TEXT    NOT NULL CHECK (amount_wei GLOB '[0-9]*' OR amount_wei GLOB '-[0-9]*'),
        tx_hash     TEXT,
        created_at  INTEGER NOT NULL
      );
      CREATE INDEX autopay_ledger_session ON autopay_ledger(session_id, id);
      CREATE TRIGGER autopay_ledger_no_update BEFORE UPDATE ON autopay_ledger
        BEGIN SELECT RAISE(ABORT, 'autopay_ledger is append-only'); END;
      CREATE TRIGGER autopay_ledger_no_delete BEFORE DELETE ON autopay_ledger
        BEGIN SELECT RAISE(ABORT, 'autopay_ledger is append-only'); END;

      -- What was attempted and what happened, per ticket, for the owner's screen (host only; never to the model).
      CREATE TABLE autopay_results (
        ticket_id   TEXT    PRIMARY KEY,
        user_id     TEXT    NOT NULL,
        wallet_id   TEXT    NOT NULL,
        chain_id    INTEGER NOT NULL,
        status      TEXT    NOT NULL CHECK (status IN ('running', 'succeeded', 'failed', 'declined')),
        report_json TEXT    NOT NULL CHECK (json_valid(report_json)),
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );
      CREATE INDEX autopay_results_user ON autopay_results(user_id, chain_id, created_at DESC);
      -- Append-only trail of every sensitive action (enable, disable, reveal, withdraw, execute). Codes only.
      CREATE TABLE autopay_audit (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id    TEXT    NOT NULL,
        wallet_id  TEXT,
        action     TEXT    NOT NULL,
        outcome    TEXT    NOT NULL,
        detail     TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TRIGGER autopay_audit_no_update BEFORE UPDATE ON autopay_audit
        BEGIN SELECT RAISE(ABORT, 'autopay_audit is append-only'); END;
      CREATE TRIGGER autopay_audit_no_delete BEFORE DELETE ON autopay_audit
        BEGIN SELECT RAISE(ABORT, 'autopay_audit is append-only'); END;
    `),
  },
  {
    version: 35,
    name: 'chat_advanced_trace',
    up: (db) => db.exec(`
      ALTER TABLE users ADD COLUMN advanced_mode_enabled INTEGER NOT NULL DEFAULT 0 CHECK (advanced_mode_enabled IN (0, 1));
      ALTER TABLE agent_messages ADD COLUMN turn_id TEXT;
      CREATE INDEX agent_messages_turn ON agent_messages(session_id, turn_id, id);
      CREATE TABLE chat_trace_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL REFERENCES users(user_id),
        chat_session_id TEXT NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
        created_at INTEGER NOT NULL
      );
      CREATE INDEX chat_trace_turn ON chat_trace_events(user_id, chat_session_id, turn_id, id);
    `),
  },
  {
    version: 36,
    name: 'chat_session_title',
    up: (db) => db.exec('ALTER TABLE agent_sessions ADD COLUMN title TEXT'),
  },
  {
    version: 37,
    name: 'confirmed_token_spending',
    // NULL means historical receipt evidence was never captured; do not backfill from input ceilings.
    up: (db) => db.exec(`
      ALTER TABLE trxn_status ADD COLUMN token_spending_json TEXT
        CHECK (token_spending_json IS NULL OR json_valid(token_spending_json));
    `),
  },
  {
    version: 38,
    name: 'transaction_intent_review',
    up: (db) => db.exec(`
      CREATE TABLE transaction_attempts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        wallet_address TEXT NOT NULL,
        chain_id INTEGER NOT NULL,
        attempt_number INTEGER NOT NULL,
        correction_count INTEGER NOT NULL,
        status TEXT NOT NULL,
        snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
        simulation_id TEXT UNIQUE REFERENCES simulation_results(id) ON DELETE CASCADE,
        review_json TEXT CHECK (review_json IS NULL OR json_valid(review_json)),
        policy_fingerprint TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (task_id, attempt_number)
      );
      CREATE INDEX transaction_attempts_scope ON transaction_attempts(user_id, session_id, task_id);
      CREATE TABLE reference_origins (
        user_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        reference TEXT NOT NULL,
        origin_json TEXT NOT NULL CHECK (json_valid(origin_json)),
        PRIMARY KEY (user_id, session_id, reference)
      );
    `),
  },
  {
    version: 39,
    name: 'transaction_wallet_progress',
    up(db) {
      // Rebuild both sides of the FK together; dropping a referenced table would cascade its references.
      const schema = (name: string) => (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as { sql: string }).sql;
      const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('trxn_status', 'execution_trxn_reference') AND sql IS NOT NULL").all() as { sql: string }[];
      const trxn = schema('trxn_status').replace("IN ('prepared', ", "IN ('prepared', 'skipped', ");
      const refs = schema('execution_trxn_reference').replace("'succeeded', 'failed'", "'succeeded', 'partially_succeeded', 'failed'");
      db.exec('CREATE TEMP TABLE wallet_progress_transactions AS SELECT * FROM trxn_status; CREATE TEMP TABLE wallet_progress_refs AS SELECT * FROM execution_trxn_reference; DROP TABLE execution_trxn_reference; DROP TABLE trxn_status;');
      db.exec(trxn);
      db.exec('INSERT INTO trxn_status SELECT * FROM wallet_progress_transactions;');
      db.exec(refs);
      db.exec('INSERT INTO execution_trxn_reference SELECT * FROM wallet_progress_refs; DROP TABLE wallet_progress_transactions; DROP TABLE wallet_progress_refs;');
      for (const index of indexes) db.exec(index.sql);
      db.exec(`CREATE TABLE execution_wallet_claims (
        chain_id INTEGER NOT NULL,
        wallet_address TEXT NOT NULL,
        execution_id TEXT NOT NULL,
        step_index INTEGER NOT NULL,
        request_id TEXT NOT NULL,
        claim_id TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (chain_id, wallet_address),
        UNIQUE (execution_id, step_index),
        FOREIGN KEY (execution_id, step_index) REFERENCES execution_trxn_reference(execution_id, step_index) ON DELETE CASCADE
      );
      INSERT INTO execution_wallet_claims (chain_id, wallet_address, execution_id, step_index, request_id, claim_id, created_at)
      SELECT chain_id, wallet_address, execution_id, step_index, attempt_id, attempt_id, updated_at FROM (
        SELECT s.chain_id, lower(json_extract(sim.final_json, '$.handoff.account.address')) AS wallet_address,
          ref.execution_id, ref.step_index, s.attempt_id, s.updated_at,
          row_number() OVER (PARTITION BY s.chain_id, lower(json_extract(sim.final_json, '$.handoff.account.address')) ORDER BY s.updated_at, s.id) AS position
        FROM trxn_status s JOIN execution_trxn_reference ref ON ref.trxn_id=s.id
        JOIN simulation_results sim ON sim.id=ref.execution_id
        WHERE s.status IN ('claiming','signing') AND s.attempt_id IS NOT NULL
          AND json_extract(sim.final_json, '$.handoff.account.address') IS NOT NULL
      ) WHERE position=1;`);
    },
  },
  {
    version: 40,
    name: 'planned_workflows',
    up: (db) => db.exec(`
      ALTER TABLE agent_runs ADD COLUMN workflow_json TEXT CHECK (workflow_json IS NULL OR json_valid(workflow_json));
      ALTER TABLE agent_steps ADD COLUMN runtime_json TEXT CHECK (runtime_json IS NULL OR json_valid(runtime_json));
      ALTER TABLE transaction_attempts ADD COLUMN root_run_id TEXT REFERENCES agent_runs(id);
      CREATE INDEX transaction_attempts_root ON transaction_attempts(root_run_id, status);
      CREATE INDEX agent_runs_workflows ON agent_runs(session_id) WHERE workflow_json IS NOT NULL;
    `),
  },
  {
    version: 41,
    name: 'unbounded_transaction_batches',
    up(db) {
      // Rebuild the referencing claims together so their FK cannot cascade-delete live claims.
      const schema = (name: string) => (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) as { sql: string }).sql;
      const refs = schema('execution_trxn_reference').replace('step_index BETWEEN 1 AND 10', 'step_index >= 1 AND step_index <= 9007199254740991');
      const claims = schema('execution_wallet_claims');
      const indexes = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('execution_trxn_reference','execution_wallet_claims') AND sql IS NOT NULL").all() as { sql: string }[];
      db.exec('CREATE TEMP TABLE unbounded_refs AS SELECT * FROM execution_trxn_reference; CREATE TEMP TABLE unbounded_claims AS SELECT * FROM execution_wallet_claims; DROP TABLE execution_wallet_claims; DROP TABLE execution_trxn_reference;');
      db.exec(refs);
      db.exec('INSERT INTO execution_trxn_reference SELECT * FROM unbounded_refs;');
      db.exec(claims);
      db.exec('INSERT INTO execution_wallet_claims SELECT * FROM unbounded_claims; DROP TABLE unbounded_refs; DROP TABLE unbounded_claims;');
      for (const index of indexes) db.exec(index.sql);
    },
  },
  {
    // Was version 40 on ui_app; renumbered after the planner branch took 40 and 41.
    version: 42,
    name: 'ticket_titles',
    up(db) {
      // A short model-written title per execution ticket ("Send 0.05 ETH to <Contact_1>"), stored sanitized.
      db.exec(`CREATE TABLE IF NOT EXISTS ticket_titles (
        ticket_id  TEXT    PRIMARY KEY,
        user_id    TEXT    NOT NULL,
        title      TEXT    NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ticket_titles_user ON ticket_titles(user_id);`);
    },
  },
  {
    version: 43,
    name: 'chat_attachments',
    up(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS chat_attachments (
          id          TEXT    PRIMARY KEY,
          user_id     TEXT    NOT NULL,
          session_id  TEXT    NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
          turn_id     TEXT    NOT NULL,
          filename    TEXT    NOT NULL,
          mime_type   TEXT    NOT NULL,
          size_bytes  INTEGER NOT NULL,
          storage_key TEXT    NOT NULL UNIQUE,
          created_at  INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS chat_attachments_session ON chat_attachments(user_id, session_id, turn_id);

        CREATE TABLE IF NOT EXISTS chat_attachment_deletes (
          storage_key TEXT    PRIMARY KEY,
          attempts    INTEGER NOT NULL DEFAULT 0,
          created_at  INTEGER NOT NULL
        );
      `);
    },
  },
  // Smart contracts: built artifacts (source, compiled code, deploy plan), RAG build jobs, and the routing
  // experiment log.
  {
    version: 44,
    name: 'smart_contracts',
    up: (db) => db.exec(`
      CREATE TABLE contract_artifacts (
        id                TEXT    PRIMARY KEY,
        user_id           TEXT    NOT NULL,
        session_id        TEXT    NOT NULL,
        chain_id          INTEGER NOT NULL,
        owner_address     TEXT    NOT NULL,
        origin            TEXT    NOT NULL CHECK (origin IN ('openzeppelin', 'rag')),
        contract_type     TEXT    NOT NULL,
        spec_json         TEXT    NOT NULL CHECK (json_valid(spec_json)),
        sources_json      TEXT    NOT NULL CHECK (json_valid(sources_json)),
        contracts_json    TEXT    NOT NULL CHECK (json_valid(contracts_json)),
        steps_json        TEXT    NOT NULL CHECK (json_valid(steps_json)),
        expectations_json TEXT    NOT NULL CHECK (json_valid(expectations_json)),
        reports_json      TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(reports_json)),
        created_at        INTEGER NOT NULL
      );
      CREATE INDEX contract_artifacts_user ON contract_artifacts(user_id, created_at DESC);
      CREATE TABLE contract_build_jobs (
        id           TEXT    PRIMARY KEY,
        user_id      TEXT    NOT NULL,
        session_id   TEXT    NOT NULL,
        chain_id     INTEGER NOT NULL,
        status       TEXT    NOT NULL CHECK (status IN ('queued', 'running', 'failed', 'succeeded')),
        stage        TEXT,
        failure_json TEXT    CHECK (failure_json IS NULL OR json_valid(failure_json)),
        request_json TEXT    NOT NULL CHECK (json_valid(request_json)),
        artifact_id  TEXT    REFERENCES contract_artifacts(id),
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      );
      CREATE INDEX contract_build_jobs_user ON contract_build_jobs(user_id, created_at DESC);
      CREATE TABLE contract_routing_log (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        mode          TEXT    NOT NULL,
        tool          TEXT    NOT NULL,
        user_id       TEXT    NOT NULL,
        session_id    TEXT    NOT NULL,
        user_text     TEXT    NOT NULL,
        spec_json     TEXT    CHECK (spec_json IS NULL OR json_valid(spec_json)),
        decision_json TEXT    NOT NULL CHECK (json_valid(decision_json)),
        intent_json   TEXT    CHECK (intent_json IS NULL OR json_valid(intent_json)),
        created_at    INTEGER NOT NULL
      );
    `),
  },
  {
    // Contract artifacts get origin 'user': code the user pasted in the Deploy flow (not generated by us).
    // SQLite cannot change a CHECK constraint, and contract_build_jobs references this table, so (as in migration 12):
    // rename aside, create the new table, rebuild the child to point at it, then drop the old one.
    // Rows stored before this migration as origin 'rag' + contract_type 'user_supplied' are relabelled 'user'.
    version: 45,
    name: 'contract_artifacts_user_origin',
    up: (db) => db.exec(`
      ALTER TABLE contract_artifacts RENAME TO contract_artifacts_v33;
      DROP INDEX contract_artifacts_user;
      CREATE TABLE contract_artifacts (
        id                TEXT    PRIMARY KEY,
        user_id           TEXT    NOT NULL,
        session_id        TEXT    NOT NULL,
        chain_id          INTEGER NOT NULL,
        owner_address     TEXT    NOT NULL,
        origin            TEXT    NOT NULL CHECK (origin IN ('openzeppelin', 'rag', 'user')),
        contract_type     TEXT    NOT NULL,
        spec_json         TEXT    NOT NULL CHECK (json_valid(spec_json)),
        sources_json      TEXT    NOT NULL CHECK (json_valid(sources_json)),
        contracts_json    TEXT    NOT NULL CHECK (json_valid(contracts_json)),
        steps_json        TEXT    NOT NULL CHECK (json_valid(steps_json)),
        expectations_json TEXT    NOT NULL CHECK (json_valid(expectations_json)),
        reports_json      TEXT    NOT NULL DEFAULT '{}' CHECK (json_valid(reports_json)),
        created_at        INTEGER NOT NULL
      );
      INSERT INTO contract_artifacts
        SELECT id, user_id, session_id, chain_id, owner_address,
               CASE WHEN origin = 'rag' AND contract_type = 'user_supplied' THEN 'user' ELSE origin END,
               contract_type, spec_json, sources_json, contracts_json, steps_json, expectations_json, reports_json, created_at
        FROM contract_artifacts_v33;
      CREATE INDEX contract_artifacts_user ON contract_artifacts(user_id, created_at DESC);

      ALTER TABLE contract_build_jobs RENAME TO contract_build_jobs_v33;
      DROP INDEX contract_build_jobs_user;
      CREATE TABLE contract_build_jobs (
        id           TEXT    PRIMARY KEY,
        user_id      TEXT    NOT NULL,
        session_id   TEXT    NOT NULL,
        chain_id     INTEGER NOT NULL,
        status       TEXT    NOT NULL CHECK (status IN ('queued', 'running', 'failed', 'succeeded')),
        stage        TEXT,
        failure_json TEXT    CHECK (failure_json IS NULL OR json_valid(failure_json)),
        request_json TEXT    NOT NULL CHECK (json_valid(request_json)),
        artifact_id  TEXT    REFERENCES contract_artifacts(id),
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      );
      INSERT INTO contract_build_jobs SELECT * FROM contract_build_jobs_v33;
      CREATE INDEX contract_build_jobs_user ON contract_build_jobs(user_id, created_at DESC);

      DROP TABLE contract_build_jobs_v33;
      DROP TABLE contract_artifacts_v33;
    `),
  },
  {
    // In-chat Analyze / Deploy of code the user pastes. The code lives ONLY here (never in agent history, never sent
    // to an LLM). context_text is the firewall-sanitized description the agent may see to answer follow-up questions.
    // code_hash pins the exact deploy plan the user confirmed, so nothing the model does can swap or alter it.
    // contract_chat_messages: the flow's transcript for the owner's chat history (never loaded into the model).
    version: 46,
    name: 'contract_chat_flows',
    up: (db) => db.exec(`
      CREATE TABLE contract_chat_flows (
        session_id     TEXT    PRIMARY KEY,
        user_id        TEXT    NOT NULL,
        kind           TEXT    NOT NULL CHECK (kind IN ('analyze', 'deploy')),
        stage          TEXT    NOT NULL CHECK (stage IN ('awaiting_expected', 'offer_fix', 'fixing', 'awaiting_args', 'awaiting_confirm', 'confirmed', 'done')),
        source         TEXT    NOT NULL,
        contract_name  TEXT,
        artifact_id    TEXT    REFERENCES contract_artifacts(id),
        code_hash      TEXT,
        job_id         TEXT,
        context_text   TEXT,
        created_at     INTEGER NOT NULL,
        updated_at     INTEGER NOT NULL
      );
      CREATE TABLE contract_chat_messages (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id  TEXT    NOT NULL,
        user_id     TEXT    NOT NULL,
        role        TEXT    NOT NULL CHECK (role IN ('user', 'assistant')),
        content     TEXT    NOT NULL,
        created_at  INTEGER NOT NULL
      );
      CREATE INDEX contract_chat_messages_session ON contract_chat_messages(session_id, id);
    `),
  },
  {
    // Which chat turn produced an artifact, so the report card under THAT reply always opens THAT contract. Without
    // it every "Show code" button in a chat resolves to the newest artifact, so an older report showed the wrong code.
    // Null for artifacts built before this migration, and for builds that did not come from a chat turn.
    version: 47,
    name: 'contract_artifacts_turn_id',
    up: (db) => db.exec(`
      ALTER TABLE contract_artifacts ADD COLUMN turn_id TEXT;
      CREATE INDEX contract_artifacts_turn ON contract_artifacts(user_id, session_id, turn_id);
    `),
  },
  {
    version: 48,
    name: 'withhold_existing_blocked_chat_inputs',
    up: (db) => db.exec(`
      UPDATE chat_trace_events
      SET payload_json = json_set(payload_json, '$.input', '[Message withheld because it may contain sensitive information]')
      WHERE kind = 'reply' AND json_extract(payload_json, '$.label') = 'Request blocked';
    `),
  },
  {
    // Autopay v2: the user's own AutopayVault contract holds the funds and enforces the hard policy on chain; this
    // instance keeps only a gas-only EXECUTOR key (ciphertext under the master key) that the vault lets make bounded
    // transfers, plus the user's local soft policy (a subset of the hard one). The v1 tables (autopay_wallets,
    // autopay_sessions, autopay_ledger, autopay_executions) are left untouched so funds in an old server-held wallet
    // stay recoverable; v2 never reads or writes them. autopay_results / autopay_audit are shared (wallet_id = vault id).
    version: 49,
    name: 'autopay_vaults',
    up: (db) => db.exec(`
      CREATE TABLE autopay_vaults (
        id                TEXT    PRIMARY KEY,
        user_id           TEXT    NOT NULL,
        chain_id          INTEGER NOT NULL,
        owner_address     TEXT    NOT NULL CHECK (owner_address = lower(owner_address) AND length(owner_address) = 42),
        vault_address     TEXT    CHECK (vault_address IS NULL OR (vault_address = lower(vault_address) AND length(vault_address) = 42)),
        executor_address  TEXT    NOT NULL UNIQUE CHECK (executor_address = lower(executor_address) AND length(executor_address) = 42),
        enc_version       INTEGER NOT NULL,
        kek_id            TEXT    NOT NULL,
        wrap_salt         TEXT    NOT NULL,
        wrapped_dek       TEXT    NOT NULL,
        key_ciphertext    TEXT    NOT NULL,
        status            TEXT    NOT NULL CHECK (status IN ('pending', 'active', 'archived')),
        paused            INTEGER NOT NULL DEFAULT 0 CHECK (paused IN (0, 1)),
        deploy_tx_hash    TEXT,
        created_at        INTEGER NOT NULL,
        updated_at        INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX autopay_vaults_live ON autopay_vaults(user_id, chain_id) WHERE status <> 'archived';
      CREATE UNIQUE INDEX autopay_vaults_address ON autopay_vaults(chain_id, vault_address) WHERE vault_address IS NOT NULL AND status <> 'archived';

      CREATE TABLE autopay_soft_policies (
        vault_id     TEXT    PRIMARY KEY REFERENCES autopay_vaults(id),
        policy_json  TEXT    NOT NULL CHECK (json_valid(policy_json)),
        updated_at   INTEGER NOT NULL
      );

      CREATE TABLE autopay_vault_executions (
        ticket_id    TEXT    PRIMARY KEY,
        vault_id     TEXT    NOT NULL REFERENCES autopay_vaults(id),
        user_id      TEXT    NOT NULL,
        status       TEXT    NOT NULL CHECK (status IN ('claimed', 'sending', 'sent', 'succeeded', 'failed')),
        reason_code  TEXT,
        created_at   INTEGER NOT NULL,
        updated_at   INTEGER NOT NULL
      );
    `),
  },
  {
    version: 50,
    name: 'agent_telemetry',
    up(db) {
      // Architecture-neutral turn telemetry (tool calls, model usage, decisions, turn boundaries).
      // Placeholder/redacted text only; read by the owner-only evaluation route.
      db.exec(`
        CREATE TABLE IF NOT EXISTS agent_telemetry (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id         TEXT    NOT NULL,
          chat_session_id TEXT    NOT NULL,
          turn_id         TEXT    NOT NULL,
          type            TEXT    NOT NULL,
          component       TEXT,
          data_json       TEXT    NOT NULL CHECK (json_valid(data_json)),
          created_at      INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS agent_telemetry_turn ON agent_telemetry(user_id, turn_id, id);
        CREATE INDEX IF NOT EXISTS agent_telemetry_session ON agent_telemetry(user_id, chat_session_id, id);
      `);
    },
  },
  {
    version: 51,
    name: 'user_api_keys',
    up(db) {
      // Per-user provider keys (Settings → API keys). Ciphertext only (AES-256-GCM under the keyring master key,
      // bound to user and kind); `hint` is the last 4 characters shown back to the owner.
      db.exec(`
        CREATE TABLE IF NOT EXISTS user_api_keys (
          user_id      TEXT    NOT NULL,
          kind         TEXT    NOT NULL CHECK (kind IN ('model', 'etherscan', 'coingecko')),
          enc_version  INTEGER NOT NULL,
          kek_id       TEXT    NOT NULL,
          sealed       TEXT    NOT NULL,
          hint         TEXT    NOT NULL CHECK (length(hint) <= 4),
          base_url     TEXT,
          model        TEXT,
          created_at   INTEGER NOT NULL,
          updated_at   INTEGER NOT NULL,
          PRIMARY KEY (user_id, kind)
        );
      `);
    },
  },
  {
    version: 52,
    name: 'model_provider_api',
    up(db) {
      db.exec(`
        ALTER TABLE user_api_keys ADD COLUMN completion_api TEXT;
        UPDATE user_api_keys SET
          completion_api = CASE WHEN base_url IS NULL THEN 'responses' ELSE 'chat_completions' END
        WHERE kind = 'model';
      `);
    },
  },
  {
    // Settings → API keys gains 'pinecone' (custom-contract retrieval index). SQLite cannot alter a CHECK, so the
    // table is rebuilt with the same rows and columns (including 52's completion_api).
    version: 53,
    name: 'user_api_keys_pinecone',
    up(db) {
      db.exec(`
        CREATE TABLE user_api_keys_next (
          user_id         TEXT    NOT NULL,
          kind            TEXT    NOT NULL CHECK (kind IN ('model', 'etherscan', 'coingecko', 'pinecone')),
          enc_version     INTEGER NOT NULL,
          kek_id          TEXT    NOT NULL,
          sealed          TEXT    NOT NULL,
          hint            TEXT    NOT NULL CHECK (length(hint) <= 4),
          base_url        TEXT,
          model           TEXT,
          created_at      INTEGER NOT NULL,
          updated_at      INTEGER NOT NULL,
          completion_api  TEXT,
          PRIMARY KEY (user_id, kind)
        );
        INSERT INTO user_api_keys_next (user_id, kind, enc_version, kek_id, sealed, hint, base_url, model, created_at, updated_at, completion_api)
          SELECT user_id, kind, enc_version, kek_id, sealed, hint, base_url, model, created_at, updated_at, completion_api
          FROM user_api_keys;
        DROP TABLE user_api_keys;
        ALTER TABLE user_api_keys_next RENAME TO user_api_keys;
      `);
    },
  },
  {
    version: 54,
    name: 'user_rpc_endpoints',
    up: (db) => db.exec(`
      CREATE TABLE user_rpc_endpoints (
        user_id TEXT NOT NULL,
        chain_id INTEGER NOT NULL,
        url TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (user_id, chain_id)
      );
    `),
  },
];
