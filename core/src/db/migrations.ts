import type { SqliteDatabase } from '../connectors/sqlcipher/index.js';
import type { Logger } from '../logger/logger.js';

/**
 * One schema change. Versions are applied in ascending order, each in its own
 * transaction, and recorded in `schema_migrations`. Never edit or reorder a
 * migration that has shipped; add a new one instead.
 */
export interface Migration {
  readonly version: number;
  /** snake_case, e.g. 'create_tool_calls'. Stored and checked on every start. */
  readonly name: string;
  readonly up: (db: SqliteDatabase) => void;
}

export type MigrationErrorCode =
  | 'MIGRATION_LIST_INVALID'
  | 'MIGRATION_NAME_MISMATCH'
  | 'DB_NEWER_THAN_CODE'
  | 'MIGRATION_FAILED';

export class MigrationError extends Error {
  constructor(
    readonly code: MigrationErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = 'MigrationError';
  }
}

const MIGRATIONS_TABLE = 'schema_migrations';

function validate(migrations: readonly Migration[]): void {
  let previous = 0;
  for (const m of migrations) {
    if (!Number.isInteger(m.version) || m.version <= previous) {
      throw new MigrationError('MIGRATION_LIST_INVALID', `Migration versions must be ascending positive integers (at ${m.version})`);
    }
    if (!/^[a-z0-9_]{1,100}$/.test(m.name)) {
      throw new MigrationError('MIGRATION_LIST_INVALID', `Migration ${m.version} has an invalid name "${m.name}"`);
    }
    previous = m.version;
  }
}

/** Apply pending migrations. Returns the versions applied in this call. */
export function runMigrations(db: SqliteDatabase, migrations: readonly Migration[], logger: Logger): number[] {
  const log = logger.child({ module: 'db.migrations' });
  validate(migrations);

  db.exec(`CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE} (
    version    INTEGER PRIMARY KEY,
    name       TEXT    NOT NULL,
    applied_at INTEGER NOT NULL
  )`);

  const applied = new Map(
    (db.prepare(`SELECT version, name FROM ${MIGRATIONS_TABLE}`).all() as Array<{ version: number; name: string }>).map(
      (row) => [row.version, row.name],
    ),
  );
  const known = new Map(migrations.map((m) => [m.version, m.name]));

  for (const [version, name] of applied) {
    const expected = known.get(version);
    if (expected === undefined) {
      throw new MigrationError(
        'DB_NEWER_THAN_CODE',
        `Database has migration ${version} (${name}) that this code does not know; refusing to run older code against a newer schema`,
      );
    }
    if (expected !== name) {
      throw new MigrationError('MIGRATION_NAME_MISMATCH', `Migration ${version} is "${name}" in the database but "${expected}" in code`);
    }
  }

  const pending = migrations.filter((m) => !applied.has(m.version));
  if (pending.length === 0) {
    log.debug({ current: migrations.at(-1)?.version ?? 0 }, 'database schema up to date');
    return [];
  }

  const record = db.prepare(`INSERT INTO ${MIGRATIONS_TABLE} (version, name, applied_at) VALUES (?, ?, ?)`);
  for (const m of pending) {
    const started = performance.now();
    try {
      db.transaction(() => {
        m.up(db);
        record.run(m.version, m.name, Date.now());
      }).immediate();
    } catch (cause) {
      log.error({ version: m.version, migration: m.name, err: cause }, 'migration failed; rolled back');
      throw new MigrationError('MIGRATION_FAILED', `Migration ${m.version} (${m.name}) failed`, { cause });
    }
    log.info({ version: m.version, migration: m.name, durationMs: +(performance.now() - started).toFixed(2) }, 'migration applied');
  }
  return pending.map((m) => m.version);
}
