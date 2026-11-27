// Migration 27: calculator_references names are unique per (user, chat), not globally.
// reference_calculator results are <Placeholder_NumberN> from the vault's per-chat counter,
// so two chats legitimately reach the same name.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3-multiple-ciphers';

import { APP_MIGRATIONS } from '../../../src/db/migrations/index.js';
import { runMigrations } from '../../../src/db/migrations.js';
import { testConfig, testLogger } from '../../helpers.js';

const V27 = APP_MIGRATIONS.findIndex((m) => m.version === 27);

/** An in-memory app database migrated up to (not including) v27. */
function beforeV27(t: { after: (fn: () => void) => void }) {
  assert.ok(V27 > 0, 'migration 27 exists');
  const db = new Database(':memory:');
  t.after(() => db.close());
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.slice(0, V27), logger);
  return { db, logger };
}

const insert = (db: Database.Database, name: string, value: number, userId: string | null, sessionId: string | null) =>
  db
    .prepare('INSERT INTO calculator_references (name, value, created_at, user_id, session_id) VALUES (?, ?, ?, ?, ?)')
    .run(name, value, 1, userId, sessionId);

const rows = (db: Database.Database) =>
  db.prepare('SELECT name, value, created_at, user_id, session_id FROM calculator_references ORDER BY rowid').all();

test('migration 27 keeps every existing row, old calc_ names and unscoped rows included', (t) => {
  const { db, logger } = beforeV27(t);
  insert(db, 'calc_0123456789abcdef', 42, 'u1', 's1');
  insert(db, 'calc_fedcba9876543210', 7, null, null); // saved before v25: no scope
  const before = rows(db);

  assert.deepEqual(runMigrations(db, APP_MIGRATIONS.slice(0, V27 + 1), logger), [27]);
  assert.deepEqual(rows(db), before);
});

test('before migration 27 two chats cannot both save <Placeholder_Number2>', (t) => {
  const { db } = beforeV27(t);
  insert(db, '<Placeholder_Number2>', 10, 'u1', 's1');
  assert.throws(() => insert(db, '<Placeholder_Number2>', 20, 'u2', 's2'), /UNIQUE constraint failed/);
});

test('after migration 27 the same name is allowed once per user and chat', (t) => {
  const { db, logger } = beforeV27(t);
  runMigrations(db, APP_MIGRATIONS.slice(0, V27 + 1), logger);

  insert(db, '<Placeholder_Number2>', 10, 'u1', 's1');
  insert(db, '<Placeholder_Number2>', 20, 'u2', 's2'); // another user
  insert(db, '<Placeholder_Number2>', 30, 'u1', 's2'); // same user, another chat
  // Same name twice in one chat is still rejected.
  assert.throws(() => insert(db, '<Placeholder_Number2>', 99, 'u1', 's1'), /UNIQUE constraint failed/);

  const lookup = db.prepare('SELECT value FROM calculator_references WHERE name = ? AND user_id = ? AND session_id = ?');
  assert.deepEqual(lookup.get('<Placeholder_Number2>', 'u1', 's1'), { value: 10 });
  assert.deepEqual(lookup.get('<Placeholder_Number2>', 'u2', 's2'), { value: 20 });
  assert.deepEqual(lookup.get('<Placeholder_Number2>', 'u1', 's2'), { value: 30 });
});

test('after migration 27 the scope index still exists', (t) => {
  const { db, logger } = beforeV27(t);
  runMigrations(db, APP_MIGRATIONS.slice(0, V27 + 1), logger);
  const index = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'calculator_references_scope'")
    .get();
  assert.deepEqual(index, { name: 'calculator_references_scope' });
});
