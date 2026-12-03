/**
 * Process-wide application database (encrypted SQLite via SQLCipher).
 *
 * Import from anywhere in core:
 *
 *   import { query, queryOne, execute, transaction, getDb } from '../db/index.js';
 *
 * The first call opens core/data/app.db (path from APP_DB_PATH), gets its key
 * from the OS keyring, and applies pending migrations. Every later call reuses
 * the same connection. This is NOT the firewall vault; the vault has a fixed
 * schema and is only accessed through the firewall.
 */
import { getConfig, type AppConfig } from '../config/env.js';
import {
  OsKeyringKeyProvider,
  SqlCipherConnector,
  keyProviderFor,
  keyringAccountForPath,
  legacyKeyringAccountForPath,
  type KeyProvider,
  type SqliteDatabase,
  type SqliteStatement,
} from '../connectors/sqlcipher/index.js';
import { getLogger, type Logger } from '../logger/logger.js';
import { APP_MIGRATIONS } from './migrations/index.js';
import { migrateCalculatorReferencesToVault } from './migrations/migrate-calculator-references.js';
import { reconcileLegacyPolicyMigration28 } from './migrations/reconcile-legacy-policy.js';
import { reconcileSmartContractMergeFork } from './migrations/reconcile-smart-contract-fork.js';
import { reconcileBlockedChatFork } from './migrations/reconcile-blocked-chat-fork.js';
import { reconcileAutopayMigrationNumber } from './migrations/reconcile-autopay-fork.js';
import { reconcilePineconeKeyMigration } from './migrations/reconcile-pinecone-key.js';
import { runMigrations, type Migration } from './migrations.js';
import type { VaultRepository } from '../repositories/vault/index.js';

/** Positional (`?`) parameters as an array, or named (`@name`) parameters as an object. */
export type SqlParams = readonly unknown[] | Readonly<Record<string, unknown>>;

export interface RunResult {
  readonly changes: number;
  readonly lastInsertRowid: number | bigint;
}

export interface InitDatabaseOptions {
  readonly config?: AppConfig;
  readonly logger?: Logger;
  /** Override for tests; production uses the OS keyring. */
  readonly keyProvider?: KeyProvider;
  readonly migrations?: readonly Migration[];
  /** Open without writing (no migrations). For inspection tooling. */
  readonly readonly?: boolean;
  /** Optional vault repository used to migrate calculator_references before v30 drops it. */
  readonly vault?: VaultRepository;
}

interface State {
  readonly connector: SqlCipherConnector;
  readonly db: SqliteDatabase;
  readonly statements: Map<string, SqliteStatement>;
  readonly cacheSize: number;
}

let state: State | null = null;
let exitHookInstalled = false;

/**
 * Open the database explicitly (e.g. at server startup, to fail fast). Optional:
 * getDb() and the helpers call this lazily. Idempotent.
 */
export function initDatabase(options: InitDatabaseOptions = {}): SqliteDatabase {
  if (state) return state.db;

  const config = options.config ?? getConfig();
  // Components add their own `module` field; pass the root logger through.
  const logger = options.logger ?? getLogger();
  const readonly = options.readonly ?? false;
  const keyProvider =
    options.keyProvider ??
    keyProviderFor({ ...config.dbKeys, keyringService: config.appDb.keyringService }, config.appDb.path);

  const connector = new SqlCipherConnector(
    { path: config.appDb.path, keyProvider, busyTimeoutMs: config.appDb.busyTimeoutMs, name: 'app', readonly },
    logger,
  );
  const db = connector.open();
  try {
    if (!readonly) {
      if (options.migrations === undefined && reconcileLegacyPolicyMigration28(db)) {
        logger.warn({ module: 'db.migrations' }, 'reconciled legacy policy migration 28 with wallet-handoff schema');
      }
      if (options.migrations === undefined && reconcileSmartContractMergeFork(db)) {
        logger.warn({ module: 'db.migrations' }, 'reconciled smart-contract fork migrations 43-46 with the merged list');
      }
      if (options.migrations === undefined && reconcileBlockedChatFork(db)) {
        logger.warn({ module: 'db.migrations' }, 'reconciled blocked-chat cleanup migration 44 with merged version 48');
      }
      if (options.migrations === undefined && reconcilePineconeKeyMigration(db)) {
        logger.warn({ module: 'db.migrations' }, 'renumbered the dockerise branch migration 52 (user_api_keys_pinecone) to 53');
      }
      if (options.migrations === undefined && reconcileAutopayMigrationNumber(db)) {
        logger.warn({ module: 'db.migrations' }, 'renumbered the autopay-v2 branch migration 48 (autopay_vaults) to 49');
      }
      if (options.migrations === undefined && options.vault) {
        migrateCalculatorReferencesToVault(db, options.vault, logger);
      }
      runMigrations(db, options.migrations ?? APP_MIGRATIONS, logger);
    }
  } catch (error) {
    connector.close();
    throw error;
  }

  state = { connector, db, statements: new Map(), cacheSize: config.appDb.statementCacheSize };
  if (!exitHookInstalled) {
    // Synchronous close on normal exit. Committed data is already durable
    // (synchronous=FULL); this only releases the file cleanly.
    process.once('exit', () => closeDatabase());
    exitHookInstalled = true;
  }
  return db;
}

/** The shared connection (better-sqlite3 API). Opens it on first use. */
export function getDb(): SqliteDatabase {
  return state?.db ?? initDatabase();
}

/** Close the shared connection. A later getDb() reopens it. */
export function closeDatabase(): void {
  if (!state) return;
  const { connector } = state;
  state = null;
  connector.close();
}

/** All rows. `query<User>('SELECT * FROM users WHERE org = ?', [orgId])` */
export function query<T = Record<string, unknown>>(sql: string, params?: SqlParams): T[] {
  const statement = prepared(sql);
  return (Array.isArray(params) ? statement.all(...params) : params ? statement.all(params) : statement.all()) as T[];
}

/** First row or undefined. */
export function queryOne<T = Record<string, unknown>>(sql: string, params?: SqlParams): T | undefined {
  const statement = prepared(sql);
  return (Array.isArray(params) ? statement.get(...params) : params ? statement.get(params) : statement.get()) as
    | T
    | undefined;
}

/** INSERT / UPDATE / DELETE. Returns affected row count and last inserted rowid. */
export function execute(sql: string, params?: SqlParams): RunResult {
  const statement = prepared(sql);
  return Array.isArray(params) ? statement.run(...params) : params ? statement.run(params) : statement.run();
}

/**
 * Run `fn` atomically (BEGIN IMMEDIATE ... COMMIT, rollback on throw). Nested
 * calls become savepoints. `fn` must be synchronous: do network/tool work
 * first, then write the results inside the transaction.
 */
export function transaction<T>(fn: () => T): T {
  return getDb().transaction(fn).immediate();
}

/** Prepared-statement cache (LRU) so repeated SQL is compiled once. */
function prepared(sql: string): SqliteStatement {
  getDb();
  const current = state!;
  const hit = current.statements.get(sql);
  if (hit) {
    current.statements.delete(sql);
    current.statements.set(sql, hit);
    return hit;
  }
  const statement = current.db.prepare(sql);
  current.statements.set(sql, statement);
  if (current.statements.size > current.cacheSize) {
    const oldest = current.statements.keys().next().value;
    if (oldest !== undefined) current.statements.delete(oldest);
  }
  return statement;
}
