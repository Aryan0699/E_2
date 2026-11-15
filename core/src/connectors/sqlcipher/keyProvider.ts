import { createHash, randomBytes } from 'node:crypto';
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
