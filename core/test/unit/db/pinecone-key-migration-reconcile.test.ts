import assert from 'node:assert/strict';
import { test } from 'node:test';
import Database from 'better-sqlite3-multiple-ciphers';
import { runMigrations } from '../../../src/db/migrations.js';
import { APP_MIGRATIONS } from '../../../src/db/migrations/index.js';
import { reconcilePineconeKeyMigration } from '../../../src/db/migrations/reconcile-pinecone-key.js';
import { testConfig, testLogger } from '../../helpers.js';

const columns = (db: Database.Database) =>
  (db.prepare("PRAGMA table_info('user_api_keys')").all() as { name: string }[]).map((c) => c.name);

test('a fresh database: 52 adds completion_api, 53 allows pinecone and keeps completion_api', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  runMigrations(db, APP_MIGRATIONS, testLogger(testConfig({})));
  assert.ok(columns(db).includes('completion_api'));
  db.prepare(`INSERT INTO user_api_keys (user_id, kind, enc_version, kek_id, sealed, hint, created_at, updated_at, completion_api)
    VALUES ('u', 'pinecone', 1, 'k', 's', 'abcd', 1, 1, NULL)`).run();
});

test('a database that ran the dockerise branch (52 = user_api_keys_pinecone) is renumbered, keeps its keys, and gains completion_api', (t) => {
  const db = new Database(':memory:');
  t.after(() => db.close());
  const logger = testLogger(testConfig({}));
  runMigrations(db, APP_MIGRATIONS.filter((m) => m.version <= 51), logger);
  db.prepare(`INSERT INTO user_api_keys (user_id, kind, enc_version, kek_id, sealed, hint, base_url, created_at, updated_at)
    VALUES ('u', 'model', 1, 'k', 's', 'abcd', NULL, 1, 1)`).run();
  // Exactly what the dockerise branch's 52 ran (before completion_api existed), recorded as version 52.
  db.exec(`
    CREATE TABLE user_api_keys_next (
      user_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('model', 'etherscan', 'coingecko', 'pinecone')),
      enc_version INTEGER NOT NULL, kek_id TEXT NOT NULL, sealed TEXT NOT NULL, hint TEXT NOT NULL CHECK (length(hint) <= 4),
      base_url TEXT, model TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (user_id, kind));
    INSERT INTO user_api_keys_next SELECT user_id, kind, enc_version, kek_id, sealed, hint, base_url, model, created_at, updated_at FROM user_api_keys;
    DROP TABLE user_api_keys;
    ALTER TABLE user_api_keys_next RENAME TO user_api_keys;
  `);
  db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (52, 'user_api_keys_pinecone', 1)").run();
  assert.throws(() => runMigrations(db, APP_MIGRATIONS, logger), { code: 'MIGRATION_NAME_MISMATCH' });

  assert.equal(reconcilePineconeKeyMigration(db as never), true);
  assert.deepEqual(runMigrations(db, APP_MIGRATIONS, logger), APP_MIGRATIONS.filter((m) => m.version >= 52 && m.version !== 53).map((m) => m.version));
  assert.ok(columns(db).includes('completion_api'));
  assert.equal((db.prepare("SELECT completion_api AS a FROM user_api_keys WHERE kind = 'model'").get() as { a: string }).a, 'responses');
  assert.equal(reconcilePineconeKeyMigration(db as never), false, 'idempotent');
});
