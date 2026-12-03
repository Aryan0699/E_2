// autopay.crypto.ts
// Sealing for the Autopay EXECUTOR key. The ONLY module that handles a plaintext private key.
//
// The executor key is gas-only: it holds none of the user's funds. Those sit in the user's own AutopayVault contract,
// which lets this key do exactly one thing (a transfer to an owner-allowlisted recipient within owner-set on-chain
// limits). So the key may be opened unattended, by the master key alone:
//
//   master key (KEK)   32 random bytes in the platform credential store (Windows Credential Manager, macOS Keychain,
//                      Linux Secret Service) or a 0600 secret file. Never in env, the database or logs.
//   data key (DEK)     random per executor; encrypts the private key.
//
//   private key = AES-256-GCM(DEK),  DEK = AES-256-GCM(HKDF(KEK, salt, "autopay/wrap-executor/v3"))
//
// The database alone opens nothing. Every ciphertext is bound by GCM additional data to its purpose, owner, vault
// record, address and chain, so a blob moved to another row fails to open. Plaintext lives in Buffers zeroed after use.

import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import fs from 'node:fs';
import { Entry } from '@napi-rs/keyring';

export const ENVELOPE_VERSION = 3;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export type AutopayCryptoErrorCode =
  | 'KEK_UNAVAILABLE'
  | 'KEK_INVALID'
  | 'KEK_FILE_INSECURE'
  | 'KEK_MISMATCH'
  | 'DECRYPT_FAILED'
  | 'UNSUPPORTED_VERSION'
  | 'KEY_ADDRESS_MISMATCH';

export class AutopayCryptoError extends Error {
  constructor(readonly code: AutopayCryptoErrorCode, options?: { cause?: unknown }) {
    super(code, options);
    this.name = 'AutopayCryptoError';
  }
}

export interface Sealed {
  readonly iv: Buffer;
  readonly tag: Buffer;
  readonly ciphertext: Buffer;
}

/** What an executor row keeps. Ciphertext and public parameters only. */
export interface ExecutorKeyRecord {
  readonly version: number;
  readonly kekId: string;
  readonly wrapSalt: Buffer;
  readonly wrappedDek: Sealed;
  readonly keyCiphertext: Sealed;
}

// ── master key backends ─────────────────────────────────────────────────────

export interface MasterKeyProvider {
  /** A fresh copy each call; the caller zeroes it. */
  getKey(): Buffer;
}

/**
 * The platform credential store, through @napi-rs/keyring: Windows Credential Manager, macOS Keychain, Linux Secret
 * Service (GNOME Keyring / KWallet). Created on first use. No plaintext fallback.
 */
export class OsKeyringMasterKey implements MasterKeyProvider {
  readonly #entry: Entry;

  constructor(service: string, account = 'autopay-master-key') {
    this.#entry = new Entry(service, account);
  }

  getKey(): Buffer {
    let stored: string | null | undefined;
    try {
      stored = this.#entry.getPassword();
      if (stored == null) {
        const created = randomBytes(KEY_BYTES);
        const hex = created.toString('hex');
        created.fill(0);
        this.#entry.setPassword(hex);
        stored = this.#entry.getPassword();
        if (stored !== hex) throw new AutopayCryptoError('KEK_UNAVAILABLE');
      }
    } catch (cause) {
      if (cause instanceof AutopayCryptoError) throw cause;
      throw new AutopayCryptoError('KEK_UNAVAILABLE', { cause });
    }
    return parseHexKey(stored);
  }
}

/**
 * A secret file (64 hex chars), for servers without a desktop keyring: a Docker/Kubernetes secret mount, systemd
 * LoadCredential, or a file provisioned by your secret manager. On Linux/macOS it must not be readable by group or
 * others. Never created here: provisioning the secret is the operator's job.
 */
export class FileMasterKey implements MasterKeyProvider {
  constructor(readonly path: string) {}

  getKey(): Buffer {
    let stat: fs.Stats;
    let text: string;
    try {
      stat = fs.statSync(this.path);
      text = fs.readFileSync(this.path, 'utf8').trim();
    } catch (cause) {
      throw new AutopayCryptoError('KEK_UNAVAILABLE', { cause });
    }
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) throw new AutopayCryptoError('KEK_FILE_INSECURE');
    return parseHexKey(text);
  }
}

/** Fixed key, for tests only. */
export class StaticMasterKey implements MasterKeyProvider {
  readonly #key: Buffer;
  constructor(key: Buffer) {
    if (key.length !== KEY_BYTES) throw new AutopayCryptoError('KEK_INVALID');
    this.#key = Buffer.from(key);
  }
  getKey(): Buffer {
    return Buffer.from(this.#key);
  }
}

export function createMasterKeyProvider(options: {
  readonly backend: 'os-keyring' | 'file';
  readonly keyringService: string;
  readonly file?: string | undefined;
}): MasterKeyProvider {
  if (options.backend === 'file') {
    if (!options.file) throw new AutopayCryptoError('KEK_UNAVAILABLE');
    return new FileMasterKey(options.file);
  }
  return new OsKeyringMasterKey(options.keyringService);
}

function parseHexKey(text: string): Buffer {
  if (!/^[0-9a-f]{64}$/i.test(text)) throw new AutopayCryptoError('KEK_INVALID');
  return Buffer.from(text, 'hex');
}

// ── primitives ──────────────────────────────────────────────────────────────

/** Domain-separated additional data: "autopay/<purpose>|v2|<field>|…". */
export function aad(purpose: string, ...fields: readonly (string | number)[]): Buffer {
  for (const field of fields) if (String(field).includes('|')) throw new TypeError('aad fields must not contain "|"');
  return Buffer.from([`autopay/${purpose}`, `v${ENVELOPE_VERSION}`, ...fields.map(String)].join('|'), 'utf8');
}

function seal(key: Buffer, plaintext: Buffer, additional: Buffer): Sealed {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(additional);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv, tag: cipher.getAuthTag(), ciphertext };
}

function open(key: Buffer, sealed: Sealed, additional: Buffer, code: AutopayCryptoErrorCode = 'DECRYPT_FAILED'): Buffer {
  if (sealed.iv.length !== IV_BYTES || sealed.tag.length !== TAG_BYTES) throw new AutopayCryptoError(code);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, sealed.iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(additional);
    decipher.setAuthTag(sealed.tag);
    return Buffer.concat([decipher.update(sealed.ciphertext), decipher.final()]);
  } catch (cause) {
    throw new AutopayCryptoError(code, { cause });
  }
}

function wrappingKey(kek: Buffer, salt: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', kek, salt, 'autopay/wrap-executor/v3', KEY_BYTES));
}

export function kekIdOf(kek: Buffer): string {
  return createHmac('sha256', kek).update('autopay/kek-id/v1').digest('hex').slice(0, 16);
}

/** Who an executor key belongs to; bound into every ciphertext. */
export interface ExecutorIds {
  readonly recordId: string;
  readonly userId: string;
  readonly address: string;
  readonly chainId: number;
}

const keyAad = (e: ExecutorIds) => aad('executor-key', e.recordId, e.userId, e.address.toLowerCase(), e.chainId);
const wrapAad = (e: ExecutorIds) => aad('executor-dek', e.recordId, e.userId, e.address.toLowerCase(), e.chainId);

export class AutopayCrypto {
  readonly #master: MasterKeyProvider;

  constructor(master: MasterKeyProvider) {
    this.#master = master;
  }

  /** Encrypts a new executor key under a new DEK, wrapped under the master key. Zeroes nothing it was given. */
  sealExecutorKey(privateKey: Buffer, ids: ExecutorIds): ExecutorKeyRecord {
    const kek = this.#master.getKey();
    const dek = randomBytes(KEY_BYTES);
    const wrapSalt = randomBytes(16);
    const wrapKey = wrappingKey(kek, wrapSalt);
    try {
      return {
        version: ENVELOPE_VERSION,
        kekId: kekIdOf(kek),
        wrapSalt,
        wrappedDek: seal(wrapKey, dek, wrapAad(ids)),
        keyCiphertext: seal(dek, privateKey, keyAad(ids)),
      };
    } finally {
      for (const buffer of [kek, dek, wrapKey]) buffer.fill(0);
    }
  }

  /** The executor key for one signature. Zeroed after `use`. */
  async withExecutorKey<T>(record: ExecutorKeyRecord, ids: ExecutorIds, use: (key: Buffer) => Promise<T> | T): Promise<T> {
    if (record.version !== ENVELOPE_VERSION) throw new AutopayCryptoError('UNSUPPORTED_VERSION');
    const kek = this.#master.getKey();
    let wrapKey: Buffer | undefined;
    let dek: Buffer | undefined;
    let key: Buffer | undefined;
    try {
      if (!safeEqualHex(kekIdOf(kek), record.kekId)) throw new AutopayCryptoError('KEK_MISMATCH');
      wrapKey = wrappingKey(kek, record.wrapSalt);
      dek = open(wrapKey, record.wrappedDek, wrapAad(ids));
      key = open(dek, record.keyCiphertext, keyAad(ids));
      return await use(key);
    } finally {
      for (const buffer of [kek, wrapKey, dek, key]) buffer?.fill(0);
    }
  }
}

export function safeEqualHex(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

export function packSealed(sealed: Sealed): string {
  return [sealed.iv, sealed.tag, sealed.ciphertext].map((part) => part.toString('base64url')).join('.');
}

export function unpackSealed(packed: string): Sealed {
  const parts = packed.split('.');
  if (parts.length !== 3) throw new AutopayCryptoError('DECRYPT_FAILED');
  const [iv, tag, ciphertext] = parts.map((part) => Buffer.from(part, 'base64url')) as [Buffer, Buffer, Buffer];
  return { iv, tag, ciphertext };
}
