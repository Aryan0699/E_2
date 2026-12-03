import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Entry } from '@napi-rs/keyring';
import { SqlCipherConnectorError } from './errors.js';

export const VAULT_KEY_BYTES = 32;

export interface KeyProvider {
  /**
   * Return the raw database key. Creating a new key is allowed only when the
   * database does not exist yet, so a lost key is never silently replaced.
   */
  getOrCreateKey(options: { allowCreate: boolean }): Buffer;
}

/**
 * Keyring account for a database file: SHA-256 of its lowercased absolute path,
 * so every file gets its own key and differently-cased spellings of the same
 * path (e.g. `c:\` vs `C:\` on Windows) map to the same entry. Matches the
 * Python `bootstrap.open_vault` derivation so both sides address the same entry
 * for the vault.
 */
export function keyringAccountForPath(absoluteDbPath: string): string {
  return createHash('sha256').update(absoluteDbPath.toLowerCase(), 'utf8').digest('hex');
}

/**
 * Account name used before paths were lowercased. Only read, as a one-time
 * fallback, so keys created under the old scheme are not lost.
 */
export function legacyKeyringAccountForPath(absoluteDbPath: string): string {
  return createHash('sha256').update(absoluteDbPath, 'utf8').digest('hex');
}

/** @deprecated Use keyringAccountForPath. */
export const vaultKeyringAccount = keyringAccountForPath;

/**
 * OS credential store (Linux Secret Service, macOS Keychain, Windows Credential
 * Manager). There is deliberately no plaintext or environment-variable fallback.
 */
export class OsKeyringKeyProvider implements KeyProvider {
  readonly #entry: Entry;
  readonly #legacyEntries: Entry[];

  /**
   * @param legacyAccounts Older account names for the same database. If the
   *   current entry is empty, the first legacy entry holding a key is copied to
   *   the current account (the legacy entry is left in place).
   */
  constructor(service: string, account: string, legacyAccounts: readonly string[] = []) {
    this.#entry = new Entry(service, account);
    this.#legacyEntries = legacyAccounts
      .filter((legacy) => legacy !== account)
      .map((legacy) => new Entry(service, legacy));
  }

  getOrCreateKey({ allowCreate }: { allowCreate: boolean }): Buffer {
    let stored: string | null | undefined;
    try {
      stored = this.#entry.getPassword();
      for (const legacy of this.#legacyEntries) {
        if (stored != null) break;
        const old = legacy.getPassword();
        if (old != null) {
          this.#entry.setPassword(old);
          stored = this.#entry.getPassword();
          if (stored !== old) throw new SqlCipherConnectorError('KEYRING_ROUNDTRIP_FAILED');
        }
      }
    } catch (cause) {
      if (cause instanceof SqlCipherConnectorError) throw cause;
      throw new SqlCipherConnectorError('KEYRING_ACCESS_FAILED', { cause });
    }

    if (stored == null) {
      if (!allowCreate) throw new SqlCipherConnectorError('VAULT_KEY_MISSING');
      const created = randomBytes(VAULT_KEY_BYTES).toString('hex');
      try {
        this.#entry.setPassword(created);
        stored = this.#entry.getPassword();
      } catch (cause) {
        throw new SqlCipherConnectorError('KEYRING_ACCESS_FAILED', { cause });
      }
      if (stored !== created) throw new SqlCipherConnectorError('KEYRING_ROUNDTRIP_FAILED');
    }

    if (!/^[0-9a-f]{64}$/i.test(stored)) throw new SqlCipherConnectorError('INVALID_VAULT_KEY');
    return Buffer.from(stored, 'hex');
  }
}

/**
 * A directory of key files, for containers and headless servers with no OS credential store (Docker secrets
 * volume, systemd credentials). One file per database: `<dir>/<account>.key` with 64 hex characters, where
 * `<account>` is `keyringAccountForPath` (the same name the keyring uses, so the Python side can derive it too).
 * The directory must not be readable by group or others (checked on POSIX). Selected by DB_KEY_BACKEND=file.
 */
export class FileKeyProvider implements KeyProvider {
  readonly #file: string;
  readonly #dir: string;

  constructor(directory: string, account: string) {
    if (!/^[0-9a-f]{64}$/.test(account)) throw new SqlCipherConnectorError('INVALID_VAULT_KEY');
    this.#dir = directory;
    this.#file = path.join(directory, `${account}.key`);
  }

  getOrCreateKey({ allowCreate }: { allowCreate: boolean }): Buffer {
    let stored: string | undefined;
    try {
      fs.mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
      if (process.platform !== 'win32' && (fs.statSync(this.#dir).mode & 0o077) !== 0) {
        throw new SqlCipherConnectorError('KEYRING_ACCESS_FAILED');
      }
      stored = fs.existsSync(this.#file) ? fs.readFileSync(this.#file, 'utf8').trim() : undefined;
      if (stored === undefined) {
        if (!allowCreate) throw new SqlCipherConnectorError('VAULT_KEY_MISSING');
        const created = randomBytes(VAULT_KEY_BYTES).toString('hex');
        // 'wx': never overwrite a key another process created in the meantime.
        try {
          fs.writeFileSync(this.#file, `${created}\n`, { mode: 0o600, flag: 'wx' });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        stored = fs.readFileSync(this.#file, 'utf8').trim();
      }
      if (process.platform !== 'win32' && (fs.statSync(this.#file).mode & 0o077) !== 0) {
        throw new SqlCipherConnectorError('KEYRING_ACCESS_FAILED');
      }
    } catch (cause) {
      if (cause instanceof SqlCipherConnectorError) throw cause;
      throw new SqlCipherConnectorError('KEYRING_ACCESS_FAILED', { cause });
    }
    if (!/^[0-9a-f]{64}$/i.test(stored)) throw new SqlCipherConnectorError('INVALID_VAULT_KEY');
    return Buffer.from(stored, 'hex');
  }
}

/** The configured key provider for one database file (OS keyring by default, key files with DB_KEY_BACKEND=file). */
export function keyProviderFor(
  options: { backend: 'os-keyring' | 'file'; keyringService: string; keyDir: string | undefined },
  absoluteDbPath: string,
): KeyProvider {
  if (options.backend === 'file') {
    if (!options.keyDir) throw new SqlCipherConnectorError('KEYRING_ACCESS_FAILED');
    return new FileKeyProvider(options.keyDir, keyringAccountForPath(absoluteDbPath));
  }
  return new OsKeyringKeyProvider(options.keyringService, keyringAccountForPath(absoluteDbPath), [
    legacyKeyringAccountForPath(absoluteDbPath),
  ]);
}
