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
 * Keyring account for a vault file: SHA-256 of its absolute path. Matches the
 * Python `bootstrap.open_vault` derivation so both sides address the same entry.
 */
export function vaultKeyringAccount(absoluteDbPath: string): string {
  return createHash('sha256').update(absoluteDbPath, 'utf8').digest('hex');
}

/**
 * OS credential store (Linux Secret Service, macOS Keychain, Windows Credential
 * Manager). There is deliberately no plaintext or environment-variable fallback.
 */
export class OsKeyringKeyProvider implements KeyProvider {
  readonly #entry: Entry;

  constructor(service: string, account: string) {
    this.#entry = new Entry(service, account);
  }

  getOrCreateKey({ allowCreate }: { allowCreate: boolean }): Buffer {
    let stored: string | null | undefined;
    try {
      stored = this.#entry.getPassword();
    } catch (cause) {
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
