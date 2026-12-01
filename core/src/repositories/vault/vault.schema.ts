import type { SqliteDatabase } from '../../connectors/sqlcipher/index.js';
import type { Logger } from '../../logger/logger.js';
import {
  CATEGORIES,
  COUNTER_TABLE,
  PLACEHOLDER_TABLE,
  VAULT_SCHEMA_VERSION,
  VAULT_TABLES,
  type Category,
} from './vault.constants.js';
import { VaultError } from './vault.errors.js';

const MAPPING_COLUMNS = ['user_id', 'session_id', 'wallet_address', 'source', 'placeholder', 'value', 'display_value'];
const COUNTER_COLUMNS = ['user_id', 'session_id', 'tag', 'next_index'];
const LEGACY_RESOLUTION_TABLE = 'tool_resolutions';

/** Same quoting/ordering as SQLiteVault._allowed (sorted by value). */
function allowed(categories: readonly Category[]): string {
  return [...categories].sort().map((c) => `'${c}'`).join(',');
}

function mappingTableDdl(): string {
  return `CREATE TABLE ${PLACEHOLDER_TABLE} (
            user_id TEXT NOT NULL COLLATE BINARY,
            session_id TEXT NOT NULL COLLATE BINARY,
            wallet_address TEXT COLLATE BINARY,
            source TEXT NOT NULL CHECK(source IN ('USER', 'EXTERNAL')),
            placeholder TEXT NOT NULL COLLATE BINARY,
            value TEXT NOT NULL COLLATE BINARY,
            display_value TEXT COLLATE BINARY,
            PRIMARY KEY(user_id, session_id, placeholder)
        )`;
}

function counterTableDdl(): string {
  return `CREATE TABLE ${COUNTER_TABLE} (
            user_id TEXT NOT NULL COLLATE BINARY,
            session_id TEXT NOT NULL COLLATE BINARY,
            tag TEXT NOT NULL CHECK(tag IN (${allowed(CATEGORIES)})),
            next_index INTEGER NOT NULL CHECK(next_index > 0),
            PRIMARY KEY(user_id, session_id, tag)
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
  const mappingColumns = (db.pragma(`table_info(${PLACEHOLDER_TABLE})`) as Array<{ name: string }>).map((c) => c.name);
  if (!sameSet(mappingColumns, MAPPING_COLUMNS)) throw new VaultError('VAULT_SCHEMA_UNSUPPORTED');
  if (!hasIndex(uniqueIndexes(db, PLACEHOLDER_TABLE), ['user_id', 'session_id', 'placeholder'])) {
    throw new VaultError('VAULT_INDEX_INVALID');
  }

  const counterColumns = (db.pragma(`table_info(${COUNTER_TABLE})`) as Array<{ name: string }>).map((c) => c.name);
  if (!sameSet(counterColumns, COUNTER_COLUMNS)) throw new VaultError('VAULT_SCHEMA_UNSUPPORTED');
  const counterIndexes = uniqueIndexes(db, COUNTER_TABLE);
  if (!hasIndex(counterIndexes, ['user_id', 'session_id', 'tag'])) {
    throw new VaultError('VAULT_INDEX_INVALID');
  }

}

/**
 * Create or migrate the encrypted vault schema. A v5 migration is atomic and
 * rejects ambiguous legacy name collisions rather than discarding mappings.
 */
export function ensureVaultSchema(db: SqliteDatabase, logger: Logger, options: { readonly: boolean }): void {
  const log = logger.child({ module: 'vault.schema' });
  const run = () => {
    let existing = listTables(db);
    let version = Number(db.pragma('user_version', { simple: true }));
    if (existing.size === 0 && !options.readonly) {
      db.exec(mappingTableDdl());
      db.exec(counterTableDdl());
      db.pragma(`user_version=${VAULT_SCHEMA_VERSION}`);
      version = VAULT_SCHEMA_VERSION;
      log.info({ tables: VAULT_TABLES, version }, 'vault schema created');
      validate(db);
      return;
    }
    if (!options.readonly && version === 5 && sameSet(existing, [
      'web3_placeholders', 'personal_placeholders', COUNTER_TABLE, LEGACY_RESOLUTION_TABLE,
    ])) {
      db.exec(mappingTableDdl());
      try {
        for (const table of ['web3_placeholders', 'personal_placeholders']) {
          db.exec(`INSERT INTO ${PLACEHOLDER_TABLE} (user_id, session_id, wallet_address, source, placeholder, value)
                   SELECT user_id, session_id, NULL,
                          CASE WHEN source='USER' THEN 'USER' ELSE 'EXTERNAL' END,
                          placeholder_name, placeholder_value FROM ${table} ORDER BY created_at, id`);
        }
      } catch (cause) {
        throw new VaultError('VAULT_SCHEMA_UNSUPPORTED', { cause });
      }
      db.exec(`CREATE TABLE session_placeholder_counters_new (
        user_id TEXT NOT NULL COLLATE BINARY, session_id TEXT NOT NULL COLLATE BINARY,
        tag TEXT NOT NULL CHECK(tag IN (${allowed(CATEGORIES)})),
        next_index INTEGER NOT NULL CHECK(next_index > 0), PRIMARY KEY(user_id, session_id, tag))`);
      db.exec(`INSERT INTO session_placeholder_counters_new
               SELECT user_id, session_id, tag, MAX(next_index) FROM ${COUNTER_TABLE}
               GROUP BY user_id, session_id, tag`);
      db.exec(`DROP TABLE ${COUNTER_TABLE}`);
      db.exec(`ALTER TABLE session_placeholder_counters_new RENAME TO ${COUNTER_TABLE}`);
      db.exec('DROP TABLE web3_placeholders; DROP TABLE personal_placeholders');
      db.pragma('user_version=6');
      version = 6;
      existing = listTables(db);
      log.info({ version }, 'vault schema migrated');
    }
    if (!options.readonly && version === 6 && sameSet(existing, [PLACEHOLDER_TABLE, COUNTER_TABLE, LEGACY_RESOLUTION_TABLE])) {
      try {
        db.exec(`INSERT INTO ${PLACEHOLDER_TABLE} (user_id, session_id, wallet_address, source, placeholder, value)
                 SELECT user_id, session_id, NULL,
                        CASE WHEN source='USER' THEN 'USER' ELSE 'EXTERNAL' END,
                        resolved_placeholder, resolved_value FROM ${LEGACY_RESOLUTION_TABLE} ORDER BY id`);
      } catch (cause) {
        throw new VaultError('VAULT_SCHEMA_UNSUPPORTED', { cause });
      }
      db.exec(`DROP TABLE ${LEGACY_RESOLUTION_TABLE}`);
      db.pragma('user_version=8');
      version = 8;
      existing = listTables(db);
    }
    if (!options.readonly && version === 7 && sameSet(existing, VAULT_TABLES)) {
      db.exec(`CREATE TABLE ${PLACEHOLDER_TABLE}_v8 (
        user_id TEXT NOT NULL COLLATE BINARY,
        session_id TEXT NOT NULL COLLATE BINARY,
        wallet_address TEXT COLLATE BINARY,
        source TEXT NOT NULL CHECK(source IN ('USER', 'EXTERNAL')),
        placeholder TEXT NOT NULL COLLATE BINARY,
        value TEXT NOT NULL COLLATE BINARY,
        PRIMARY KEY(user_id, session_id, placeholder)
      )`);
      db.exec(`INSERT INTO ${PLACEHOLDER_TABLE}_v8 (user_id, session_id, wallet_address, source, placeholder, value)
               SELECT user_id,
                      session_id,
                      CASE WHEN wallet_address = '' THEN NULL ELSE wallet_address END,
                      CASE WHEN wallet_address IS NULL THEN 'EXTERNAL' ELSE 'USER' END,
                      placeholder,
                      value
               FROM ${PLACEHOLDER_TABLE}`);
      db.exec(`DROP TABLE ${PLACEHOLDER_TABLE}`);
      db.exec(`ALTER TABLE ${PLACEHOLDER_TABLE}_v8 RENAME TO ${PLACEHOLDER_TABLE}`);
      db.pragma('user_version=8');
      version = 8;
      existing = listTables(db);
      log.info({ version }, 'vault schema migrated to v8');
    }
    if (!options.readonly && version === 8 && sameSet(existing, VAULT_TABLES)) {
      db.exec(`CREATE TABLE session_placeholder_counters_v9 (
        user_id TEXT NOT NULL COLLATE BINARY, session_id TEXT NOT NULL COLLATE BINARY,
        tag TEXT NOT NULL CHECK(tag IN (${allowed(CATEGORIES)})),
        next_index INTEGER NOT NULL CHECK(next_index > 0),
        PRIMARY KEY(user_id, session_id, tag)
      )`);
      db.exec(`INSERT INTO session_placeholder_counters_v9
               SELECT user_id, session_id, tag, next_index FROM ${COUNTER_TABLE}`);
      db.exec(`DROP TABLE ${COUNTER_TABLE}`);
      db.exec(`ALTER TABLE session_placeholder_counters_v9 RENAME TO ${COUNTER_TABLE}`);
      db.pragma('user_version=9');
      version = 9;
      log.info({ version }, 'vault schema migrated to v9');
    }
    if (!options.readonly && version === 9 && sameSet(existing, VAULT_TABLES)) {
      db.exec(`CREATE TABLE session_placeholder_counters_v10 (
        user_id TEXT NOT NULL COLLATE BINARY, session_id TEXT NOT NULL COLLATE BINARY,
        tag TEXT NOT NULL CHECK(tag IN (${allowed(CATEGORIES)})),
        next_index INTEGER NOT NULL CHECK(next_index > 0),
        PRIMARY KEY(user_id, session_id, tag)
      )`);
      db.exec(`INSERT INTO session_placeholder_counters_v10
               SELECT user_id, session_id, tag, next_index FROM ${COUNTER_TABLE}`);
      db.exec(`DROP TABLE ${COUNTER_TABLE}`);
      db.exec(`ALTER TABLE session_placeholder_counters_v10 RENAME TO ${COUNTER_TABLE}`);
      db.pragma('user_version=10');
      version = 10;
      log.info({ version }, 'vault schema migrated to v10');
    }
    if (!options.readonly && version === 10 && sameSet(existing, VAULT_TABLES)) {
      // Additive and atomic with the rest of this transaction. A table created by the steps above already has the column.
      const columns = (db.pragma(`table_info(${PLACEHOLDER_TABLE})`) as Array<{ name: string }>).map((c) => c.name);
      if (!columns.includes('display_value')) db.exec(`ALTER TABLE ${PLACEHOLDER_TABLE} ADD COLUMN display_value TEXT COLLATE BINARY`);
      db.pragma(`user_version=${VAULT_SCHEMA_VERSION}`);
      version = VAULT_SCHEMA_VERSION;
      log.info({ version }, 'vault schema migrated');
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
