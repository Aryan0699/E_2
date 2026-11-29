import type { SqliteDatabase } from '../../connectors/sqlcipher/index.js';
import { MigrationError } from '../migrations.js';

/**
 * One local policy build used version 28 for the wallet-address rename before
 * the wallet-handoff build published version 28 for ticket snapshots. Reconcile
 * only that exact, verified schema so both changes are present at versions 28/29.
 */
export function reconcileLegacyPolicyMigration28(db: SqliteDatabase): boolean {
  const migrationsTable = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
  ).get();
  if (!migrationsTable) return false;

  return db.transaction(() => {
    const legacy = db.prepare(
      'SELECT name, applied_at FROM schema_migrations WHERE version = 28',
    ).get() as { name: string; applied_at: number } | undefined;
    if (legacy?.name !== 'name_policy_wallet_address') return false;

    const later = db.prepare('SELECT name FROM schema_migrations WHERE version = 29').get();
    const columns = new Set(
      (db.prepare('PRAGMA table_info(user_policy_configs)').all() as { name: string }[])
        .map((column) => column.name),
    );
    const snapshotExists = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'execution_ticket_snapshots'",
    ).get();
    if (later || !columns.has('wallet_address') || columns.has('wallet_id') || snapshotExists) {
      throw new MigrationError(
        'MIGRATION_NAME_MISMATCH',
        'Legacy migration 28 has an unexpected schema; refusing automatic reconciliation',
      );
    }

    db.exec(`
      CREATE TABLE execution_ticket_snapshots (
        execution_id TEXT PRIMARY KEY REFERENCES simulation_results(id) ON DELETE CASCADE,
        snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json))
      );
    `);
    db.prepare('UPDATE schema_migrations SET name = ?, applied_at = ? WHERE version = 28')
      .run('execution_ticket_snapshots', Date.now());
    db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
      .run(29, 'name_policy_wallet_address', legacy.applied_at);
    return true;
  }).immediate();
}
