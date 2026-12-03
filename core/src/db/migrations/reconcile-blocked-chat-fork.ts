import type { SqliteDatabase } from '../../connectors/sqlcipher/index.js';

/**
 * The earlier chat branch shipped the blocked-input cleanup as migration 44.
 * The merged migration list places the same cleanup at 48, after four contract
 * migrations. Move only that exact, already-applied record; runMigrations then
 * applies the missing contract migrations without repeating the cleanup.
 */
export function reconcileBlockedChatFork(db: SqliteDatabase): boolean {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get()) return false;
  const rows = db.prepare('SELECT version, name FROM schema_migrations WHERE version >= 43 ORDER BY version')
    .all() as Array<{ version: number; name: string }>;
  if (rows.length !== 2 || rows[0]?.version !== 43 || rows[0].name !== 'chat_attachments'
      || rows[1]?.version !== 44 || rows[1].name !== 'withhold_existing_blocked_chat_inputs') return false;
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'contract_artifacts'").get()) return false;
  db.prepare("UPDATE schema_migrations SET version = 48 WHERE version = 44 AND name = 'withhold_existing_blocked_chat_inputs'").run();
  return true;
}
