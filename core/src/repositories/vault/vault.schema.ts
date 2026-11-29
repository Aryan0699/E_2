import type { SqliteDatabase } from '../../connectors/sqlcipher/index.js';
import type { Logger } from '../../logger/logger.js';
import {
  CATEGORIES,
  COUNTER_TABLE,
  MAPPING_TABLES,
  PERSONAL_CATEGORIES,
  PERSONAL_TABLE,
  RESOLUTION_TABLE,
  VAULT_SCHEMA_VERSION,
  VAULT_TABLES,
  WEB3_CATEGORIES,
  WEB3_TABLE,
  type Category,
} from './vault.constants.js';
import { VaultError } from './vault.errors.js';

const MAPPING_COLUMNS = [
  'id', 'user_id', 'session_id', 'prompt_id', 'source',
  'placeholder_name', 'placeholder_value', 'tag', 'created_at', 'display_value',
];
/** Schema version that added mapping display_value; v5 databases are upgraded in place. */
const PREVIOUS_SCHEMA_VERSION = 5;
const COUNTER_COLUMNS = ['user_id', 'session_id', 'source', 'tag', 'next_index'];
const RESOLUTION_COLUMNS = [
  'id', 'user_id', 'session_id', 'source', 'source_placeholder',
  'resolved_placeholder', 'resolved_value', 'tag', 'resolver', 'created_at',
];

/** Same quoting/ordering as SQLiteVault._allowed (sorted by value). */
function allowed(categories: readonly Category[]): string {
  return [...categories].sort().map((c) => `'${c}'`).join(',');
}

function mappingTableDdl(table: string, categories: readonly Category[]): string {
  return `CREATE TABLE ${table} (
            id INTEGER PRIMARY KEY,
            user_id TEXT NOT NULL COLLATE BINARY,
            session_id TEXT NOT NULL COLLATE BINARY,
            prompt_id TEXT NOT NULL COLLATE BINARY,
            source TEXT NOT NULL CHECK(source IN ('USER','EXTERNAL')),
            placeholder_name TEXT NOT NULL COLLATE BINARY,
            placeholder_value TEXT NOT NULL COLLATE BINARY,
            tag TEXT NOT NULL CHECK(tag IN (${allowed(categories)})),
            created_at REAL NOT NULL,
            display_value TEXT,
            UNIQUE(user_id, session_id, source, tag, placeholder_name),
            UNIQUE(user_id, session_id, prompt_id, source, tag, placeholder_value)
        )`;
}

function counterTableDdl(): string {
  return `CREATE TABLE ${COUNTER_TABLE} (
            user_id TEXT NOT NULL COLLATE BINARY,
            session_id TEXT NOT NULL COLLATE BINARY,
            source TEXT NOT NULL CHECK(source IN ('USER','EXTERNAL')),
            tag TEXT NOT NULL CHECK(tag IN (${allowed(CATEGORIES)})),
            next_index INTEGER NOT NULL CHECK(next_index > 0),
            PRIMARY KEY(user_id, session_id, source, tag)
        )`;
}

function resolutionTableDdl(): string {
  return `CREATE TABLE ${RESOLUTION_TABLE} (
            id INTEGER PRIMARY KEY,
            user_id TEXT NOT NULL COLLATE BINARY,
            session_id TEXT NOT NULL COLLATE BINARY,
            source TEXT NOT NULL CHECK(source IN ('USER','EXTERNAL')),
            source_placeholder TEXT NOT NULL COLLATE BINARY,
            resolved_placeholder TEXT NOT NULL COLLATE BINARY,
            resolved_value TEXT NOT NULL COLLATE BINARY,
            tag TEXT NOT NULL CHECK(tag IN (${allowed(CATEGORIES)})),
            resolver TEXT NOT NULL COLLATE BINARY,
            created_at REAL NOT NULL,
            UNIQUE(user_id, session_id, source, source_placeholder),
            UNIQUE(user_id, session_id, source, resolved_placeholder)
        )`;
}

function listTables(db: SqliteDatabase): Set<string> {
  return new Set(
    db
      .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'`)
      .pluck()
      .all() as string[],
  );
}

function sameSet(a: Iterable<string>, b: Iterable<string>): boolean {
  const left = new Set(a);
  const right = new Set(b);
  return left.size === right.size && [...left].every((x) => right.has(x));
}

function uniqueIndexes(db: SqliteDatabase, table: string): string[][] {
  const indexes = db.pragma(`index_list(${table})`) as Array<{ name: string; unique: number }>;
  return indexes
    .filter((index) => index.unique === 1)
    .map((index) =>
      (db.pragma(`index_info("${index.name.replaceAll('"', '""')}")`) as Array<{ name: string }>).map(
        (column) => column.name,
      ),
    );
}

function hasIndex(indexes: string[][], expected: string[]): boolean {
  return indexes.some((cols) => cols.length === expected.length && cols.every((c, i) => c === expected[i]));
}

function validate(db: SqliteDatabase): void {
  for (const table of MAPPING_TABLES) {
    const columns = (db.pragma(`table_info(${table})`) as Array<{ name: string }>).map((c) => c.name);
    if (!sameSet(columns, MAPPING_COLUMNS)) throw new VaultError('VAULT_SCHEMA_UNSUPPORTED');
    const prefix = ['user_id', 'session_id', 'source', 'tag'];
    const indexes = uniqueIndexes(db, table);
    if (
      !hasIndex(indexes, [...prefix, 'placeholder_name']) ||
      !hasIndex(indexes, ['user_id', 'session_id', 'prompt_id', 'source', 'tag', 'placeholder_value'])
    ) {
      throw new VaultError('VAULT_INDEX_INVALID');
    }
  }

  const counterColumns = (db.pragma(`table_info(${COUNTER_TABLE})`) as Array<{ name: string }>).map((c) => c.name);
  if (!sameSet(counterColumns, COUNTER_COLUMNS)) throw new VaultError('VAULT_SCHEMA_UNSUPPORTED');
  const counterIndexes = uniqueIndexes(db, COUNTER_TABLE);
  if (!hasIndex(counterIndexes, ['user_id', 'session_id', 'source', 'tag'])) {
    throw new VaultError('VAULT_INDEX_INVALID');
  }

  const columns = (db.pragma(`table_info(${RESOLUTION_TABLE})`) as Array<{ name: string }>).map((c) => c.name);
  if (!sameSet(columns, RESOLUTION_COLUMNS)) throw new VaultError('VAULT_SCHEMA_UNSUPPORTED');
  const prefix = ['user_id', 'session_id', 'source'];
  const indexes = uniqueIndexes(db, RESOLUTION_TABLE);
  if (!hasIndex(indexes, [...prefix, 'source_placeholder']) || !hasIndex(indexes, [...prefix, 'resolved_placeholder'])) {
    throw new VaultError('VAULT_INDEX_INVALID');
  }
}

/**
 * Create the current schema on an empty database, then validate it. The only migration is
 * v5 -> v6: add the nullable mapping column display_value (exact text the user typed). Any
 * other version is rejected. Read-only connections never migrate.
 */
export function ensureVaultSchema(db: SqliteDatabase, logger: Logger, options: { readonly: boolean }): void {
  const log = logger.child({ module: 'vault.schema' });
  const run = () => {
    const existing = listTables(db);
    let version = Number(db.pragma('user_version', { simple: true }));
    if (existing.size === 0 && !options.readonly) {
      db.exec(mappingTableDdl(WEB3_TABLE, WEB3_CATEGORIES));
      db.exec(mappingTableDdl(PERSONAL_TABLE, PERSONAL_CATEGORIES));
      db.exec(counterTableDdl());
      db.exec(resolutionTableDdl());
      db.pragma(`user_version=${VAULT_SCHEMA_VERSION}`);
      version = VAULT_SCHEMA_VERSION;
      log.info({ tables: VAULT_TABLES, version }, 'vault schema created');
      validate(db);
      return;
    }
    if (sameSet(existing, VAULT_TABLES) && version === PREVIOUS_SCHEMA_VERSION && !options.readonly) {
      for (const table of MAPPING_TABLES) {
        const columns = (db.pragma(`table_info(${table})`) as Array<{ name: string }>).map((c) => c.name);
        if (!columns.includes('display_value')) db.exec(`ALTER TABLE ${table} ADD COLUMN display_value TEXT`);
      }
      db.pragma(`user_version=${VAULT_SCHEMA_VERSION}`);
      version = VAULT_SCHEMA_VERSION;
      log.info({ from: PREVIOUS_SCHEMA_VERSION, version }, 'vault schema upgraded');
    }
    if (!sameSet(existing, VAULT_TABLES) || version !== VAULT_SCHEMA_VERSION) {
      log.error({ tables: [...existing], version }, 'vault schema unsupported');
      throw new VaultError('VAULT_SCHEMA_UNSUPPORTED');
    }
    validate(db);
    log.info({ version }, 'vault schema validated');
  };
  if (options.readonly) run();
  else db.transaction(run).immediate();
}
