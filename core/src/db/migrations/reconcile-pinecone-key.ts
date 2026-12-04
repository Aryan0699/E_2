// The dockerise branch shipped `user_api_keys_pinecone` as migration 52; merged_branch then took 52 for
// `model_provider_api`, and the Pinecone migration moved to 53. A database that ran the dockerise branch first has
// (52, 'user_api_keys_pinecone') and would stop with MIGRATION_NAME_MISMATCH. Relabel that row as 53: its table is
// exactly migration 53's minus `completion_api`, which the now-pending migration 52 adds with ALTER TABLE.
import type { SqliteDatabase } from '../../connectors/sqlcipher/index.js';

export function reconcilePineconeKeyMigration(db: SqliteDatabase): boolean {
  const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!hasTable) return false;
  const row = db.prepare('SELECT name FROM schema_migrations WHERE version = 52').get() as { name: string } | undefined;
  const has53 = db.prepare('SELECT 1 FROM schema_migrations WHERE version = 53').get();
  if (row?.name !== 'user_api_keys_pinecone' || has53) return false;
  db.prepare("UPDATE schema_migrations SET version = 53 WHERE version = 52 AND name = 'user_api_keys_pinecone'").run();
  return true;
}
