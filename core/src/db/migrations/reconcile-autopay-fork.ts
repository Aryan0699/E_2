// The autopay-v2 branch first shipped its table as migration 48 (`autopay_vaults`); merged_branch then took 48 for
// `withhold_existing_blocked_chat_inputs`, and autopay moved to 49. A database that ran the branch before that merge has
// (48, 'autopay_vaults') and would stop with MIGRATION_NAME_MISMATCH. Relabel that row as 49: the tables it created are
// exactly migration 49's. The upstream 48 (an idempotent UPDATE of chat-trace text) is then applied by the normal run.
import type { SqliteDatabase } from '../../connectors/sqlcipher/index.js';

export function reconcileAutopayMigrationNumber(db: SqliteDatabase): boolean {
  const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get();
  if (!hasTable) return false;
  const row = db.prepare('SELECT name FROM schema_migrations WHERE version = 48').get() as { name: string } | undefined;
  const has49 = db.prepare('SELECT 1 FROM schema_migrations WHERE version = 49').get();
  if (row?.name !== 'autopay_vaults' || has49) return false;
  db.prepare("UPDATE schema_migrations SET version = 49 WHERE version = 48 AND name = 'autopay_vaults'").run();
  return true;
}
