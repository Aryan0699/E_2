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
];
