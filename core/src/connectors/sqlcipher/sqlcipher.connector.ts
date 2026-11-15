import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import type { Logger } from '../../logger/logger.js';
import { SqlCipherConnectorError } from './errors.js';
import { VAULT_KEY_BYTES, type KeyProvider } from './keyProvider.js';

export type SqliteDatabase = Database.Database;
export type SqliteStatement = Database.Statement<unknown[]>;

export interface SqlCipherConnectorOptions {
  /** Absolute path to the database file. */
  readonly path: string;
  readonly keyProvider: KeyProvider;
  readonly busyTimeoutMs: number;
  /** Short name used in logs, e.g. 'vault' or 'app'. */
  readonly name?: string;
  /** Open read-only (e.g. for ad-hoc queries). Never creates the file or key. */
  readonly readonly?: boolean;
}

export interface SqlCipherDiagnostics {
  readonly cipher: string;
  readonly schemaVersion: number;
  readonly tables: string[];
  readonly databaseMode: string;
  readonly directoryMode: string;
}

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/**
 * Owns one SQLCipher connection to one database file (vault, app DB, ...).
 * Settings mirror the Python
 * `SQLCipherEncryption` (SQLCipher 4 format, raw 32-byte key, rollback journal,
 * full sync, in-memory temp store) so the file stays interoperable with
 * `input_guardrails.scripts.check_vault`.
 */
export class SqlCipherConnector {
  readonly #options: SqlCipherConnectorOptions;
  readonly #logger: Logger;
  #db: SqliteDatabase | null = null;

  constructor(options: SqlCipherConnectorOptions, logger: Logger) {
    if (!path.isAbsolute(options.path)) throw new SqlCipherConnectorError('UNSAFE_VAULT_PATH');
    this.#options = options;
    this.#logger = logger.child({ module: 'connector.sqlcipher', db: options.name ?? path.basename(options.path) });
  }

  get isOpen(): boolean {
    return this.#db !== null;
  }

  /** The open connection. Throws if `open()` has not been called. */
  get db(): SqliteDatabase {
    if (!this.#db) throw new SqlCipherConnectorError('VAULT_NOT_OPEN');
    return this.#db;
  }

  open(): SqliteDatabase {
    if (this.#db) return this.#db;
    const { path: dbPath, readonly = false } = this.#options;
    const started = performance.now();
    this.#logger.info({ dbPath, readonly }, 'opening encrypted database');

    const existing = this.#prepareFilesystem(dbPath, readonly);
    const key = this.#options.keyProvider.getOrCreateKey({ allowCreate: !existing && !readonly });
    this.#logger.debug({ createdKey: !existing && !readonly }, 'database key obtained from OS keyring');

    let db: SqliteDatabase | null = null;
    try {
      if (key.length !== VAULT_KEY_BYTES) throw new SqlCipherConnectorError('INVALID_VAULT_KEY');
      if (!existing && !readonly) this.#createFile(dbPath);

      db = new Database(dbPath, {
        readonly,
        fileMustExist: true,
        timeout: this.#options.busyTimeoutMs,
      });
      // Cipher scheme must be selected before the key is applied.
      db.pragma(`cipher='sqlcipher'`);
      db.pragma('legacy=4');
      db.pragma(`key="x'${key.toString('hex')}'"`);
      this.#verifyKey(db);
      db.pragma('temp_store=MEMORY');
      db.pragma('foreign_keys=ON');
      if (!readonly) {
        // DELETE avoids persistent WAL sidecars; rollback pages remain encrypted.
        db.pragma('journal_mode=DELETE');
        db.pragma('synchronous=FULL');
      }
    } catch (error) {
      db?.close();
      if (error instanceof SqlCipherConnectorError) throw error;
      throw new SqlCipherConnectorError('VAULT_ENCRYPTION_INIT_FAILED', { cause: error });
    } finally {
      key.fill(0);
    }

    this.#db = db;
    this.#logger.info(
      { dbPath, readonly, created: !existing, durationMs: +(performance.now() - started).toFixed(2) },
      'encrypted database opened',
    );
    return db;
  }

  diagnostics(): SqlCipherDiagnostics {
    const db = this.db;
    try {
      const tables = db
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
        .pluck()
        .all() as string[];
      return {
        cipher: String(db.pragma('cipher', { simple: true })),
        schemaVersion: Number(db.pragma('user_version', { simple: true })),
        tables,
        databaseMode: modeOf(this.#options.path),
        directoryMode: modeOf(path.dirname(this.#options.path)),
      };
    } catch (cause) {
      throw new SqlCipherConnectorError('VAULT_DIAGNOSTICS_FAILED', { cause });
    }
  }

  close(): void {
    if (!this.#db) return;
    this.#db.close();
    this.#db = null;
    this.#logger.info('encrypted database closed');
  }

  /** Returns whether a non-empty database already exists. */
  #prepareFilesystem(dbPath: string, readonly: boolean): boolean {
    const dir = path.dirname(dbPath);
    try {
      if (!readonly) {
        fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE });
        fs.chmodSync(dir, DIR_MODE);
      }
      if (fs.realpathSync(dir) !== dir) throw new SqlCipherConnectorError('UNSAFE_VAULT_PATH');
      const stat = fs.lstatSync(dbPath, { throwIfNoEntry: false });
      if (stat && !stat.isFile()) throw new SqlCipherConnectorError('UNSAFE_VAULT_PATH');
      if (readonly && !stat) throw new SqlCipherConnectorError('VAULT_NOT_FOUND');
      return stat !== undefined && stat.size > 0;
    } catch (error) {
      if (error instanceof SqlCipherConnectorError) throw error;
      throw new SqlCipherConnectorError('UNSAFE_VAULT_PATH', { cause: error });
    }
  }

  #createFile(dbPath: string): void {
    const { O_CREAT, O_RDWR, O_NOFOLLOW } = fs.constants;
    const fd = fs.openSync(dbPath, O_CREAT | O_RDWR | O_NOFOLLOW, FILE_MODE);
    try {
      if (!fs.fstatSync(fd).isFile()) throw new SqlCipherConnectorError('UNSAFE_VAULT_PATH');
      fs.fchmodSync(fd, FILE_MODE);
    } finally {
      fs.closeSync(fd);
    }
  }

  #verifyKey(db: SqliteDatabase): void {
    try {
      db.prepare('SELECT count(*) FROM sqlite_master').pluck().get();
    } catch (cause) {
      throw new SqlCipherConnectorError('VAULT_WRONG_KEY_OR_NOT_ENCRYPTED', { cause });
    }
  }
}

function modeOf(target: string): string {
  return `0o${(fs.statSync(target).mode & 0o777).toString(8)}`;
}
