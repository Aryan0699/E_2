import type { SqliteDatabase } from '../../connectors/sqlcipher/index.js';
import { MigrationError } from '../migrations.js';
import { APP_MIGRATIONS } from './index.js';

/**
 * The smart-contract branch published its migrations at versions 43-46 while
 * the planner branch published `chat_attachments` at 43. Merging the two
 * renumbered the smart-contract migrations to 44-47, so a database migrated by
 * the pre-merge branch is one version behind from 43 on and `runMigrations`
 * stops with MIGRATION_NAME_MISMATCH at 43.
 *
 * Reconcile only that exact, verified fork: shift the forked rows up by one and
 * apply the missing `chat_attachments` migration at 43. Any other shape is left
 * alone so `runMigrations` reports it.
 */

/** The forked branch's 43, 44, ... — i.e. code versions 44, 45, ... */
const FORK_START = 43;
const FORKED_NAMES = [
  'smart_contracts',
  'contract_artifacts_user_origin',
  'contract_chat_flows',
  'contract_artifacts_turn_id',
] as const;

interface Row {
  readonly version: number;
  readonly name: string;
  readonly applied_at: number;
}

export function reconcileSmartContractMergeFork(db: SqliteDatabase): boolean {
  const migrationsTable = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get();
  if (!migrationsTable) return false;

  const missing = APP_MIGRATIONS.find((m) => m.version === FORK_START);
  if (missing?.name !== 'chat_attachments') return false;

  return db.transaction(() => {
    const tail = db
      .prepare('SELECT version, name, applied_at FROM schema_migrations WHERE version >= ? ORDER BY version')
      .all(FORK_START) as Row[];
    if (tail.length === 0 || tail.length > FORKED_NAMES.length) return false;

    const forked = tail.every((row, index) => row.version === FORK_START + index && row.name === FORKED_NAMES[index]);
    if (!forked) return false;

    const attachments = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name IN ('chat_attachments', 'chat_attachment_deletes')")
      .get();
    if (attachments) {
      throw new MigrationError(
        'MIGRATION_NAME_MISMATCH',
        'Database looks like the smart-contract fork but already has chat_attachments tables; refusing automatic reconciliation',
      );
    }

    db.prepare('DELETE FROM schema_migrations WHERE version >= ?').run(FORK_START);
    const insert = db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)');
    missing.up(db);
    insert.run(FORK_START, missing.name, Date.now());
    for (const row of tail) insert.run(row.version + 1, row.name, row.applied_at);
    return true;
  }).immediate();
}
