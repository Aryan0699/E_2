// autopay.crypto.ts
// Key hierarchy for autopay. The ONLY module that handles a plaintext private key.
//
//   master key (KEK)      32 random bytes in the platform credential store (Windows Credential Manager, macOS
//                         Keychain, Linux Secret Service) or, on headless servers, a 0600 secret file (Docker/K8s
//                         secret mount). Never in env, the database or logs.
//   passphrase key (PDK)  scrypt(user passphrase, per-wallet salt). The passphrase is never stored.
//   session token         32 random bytes, given to the user as "aps_…" when autopay is turned on. The server stores
//                         only its SHA-256 (the session id). Never given to the model.
//   data key (DEK)        random per wallet; encrypts the private key.
//
//   private key  = AES-256-GCM(DEK)
//   DEK          wrapped twice, under keys that each need the master key AND a user secret:
//                  wallet row:  HKDF(KEK ‖ PDK)    → only the passphrase can start a session / export / withdraw
//                  session row: HKDF(KEK ‖ token)  → only the session token can sign
//
// So the database alone, the master key alone, or both together sign nothing. Every ciphertext is bound by GCM
// additional data to its purpose, owner, wallet and session, so a blob moved to another row fails to open. Plaintext
// lives in Buffers zeroed right after use.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';
import fs from 'node:fs';
import { Entry } from '@napi-rs/keyring';

export const ENVELOPE_VERSION = 2;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const TOKEN_PREFIX = 'aps_';

export type AutopayCryptoErrorCode =
  | 'KEK_UNAVAILABLE'
  | 'KEK_INVALID'
  | 'KEK_FILE_INSECURE'
  | 'KEK_MISMATCH'
  | 'DECRYPT_FAILED'
  | 'PASSPHRASE_INVALID'
  | 'TOKEN_INVALID'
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

export interface KdfParams {
  readonly salt: string; // base64url
  readonly N: number;
  readonly r: number;
  readonly p: number;
}

/** What a wallet row keeps. Ciphertext and public parameters only. */
export interface WalletKeyRecord {
  readonly version: number;
  readonly kekId: string;
  readonly kdf: KdfParams;
  readonly wrapSalt: Buffer;
  readonly wrappedDek: Sealed;
  readonly keyCiphertext: Sealed;
}

/** What a session row keeps: the wallet's DEK, wrapped under the session token. */
export interface SessionKeyRecord {
  readonly wrapSalt: Buffer;
  readonly wrappedDek: Sealed;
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

/** HKDF-SHA256 over (master key ‖ user secret): both are needed to get the wrapping key. */
function wrappingKey(kek: Buffer, userSecret: Buffer, salt: Buffer, info: string): Buffer {
  const ikm = Buffer.concat([kek, userSecret]);
  try {
    return Buffer.from(hkdfSync('sha256', ikm, salt, info, KEY_BYTES));
  } finally {
    ikm.fill(0);
  }
}

const DEFAULT_KDF = { N: 2 ** 17, r: 8, p: 1 } as const;

function scryptAsync(passphrase: string, kdf: KdfParams): Promise<Buffer> {
  if (kdf.N < 2 ** 15 || kdf.N > 2 ** 20 || kdf.r < 8 || kdf.p < 1 || kdf.p > 4) {
    return Promise.reject(new AutopayCryptoError('UNSUPPORTED_VERSION'));
  }
  return new Promise((resolve, reject) => {
    scrypt(
      passphrase.normalize('NFKC'),
      Buffer.from(kdf.salt, 'base64url'),
      KEY_BYTES,
      { N: kdf.N, r: kdf.r, p: kdf.p, maxmem: 256 * 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(key)),
    );
  });
}

export function kekIdOf(kek: Buffer): string {
  return createHmac('sha256', kek).update('autopay/kek-id/v1').digest('hex').slice(0, 16);
}

// ── session tokens ──────────────────────────────────────────────────────────

/** A new session token: the raw bytes (for wrapping) and the string the user keeps. */
export function newSessionToken(): { readonly raw: Buffer; readonly token: string; readonly sessionId: string } {
  const raw = randomBytes(KEY_BYTES);
  return { raw, token: `${TOKEN_PREFIX}${raw.toString('base64url')}`, sessionId: sessionIdOf(raw) };
}

/** Parses "aps_…" back to its bytes; throws TOKEN_INVALID for anything else. */
export function parseSessionToken(token: string): Buffer {
  if (typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX)) throw new AutopayCryptoError('TOKEN_INVALID');
  const raw = Buffer.from(token.slice(TOKEN_PREFIX.length), 'base64url');
  if (raw.length !== KEY_BYTES || `${TOKEN_PREFIX}${raw.toString('base64url')}` !== token) {
    throw new AutopayCryptoError('TOKEN_INVALID');
  }
  return raw;
}

/** What the database stores for a session: the token's SHA-256, never the token. */
export function sessionIdOf(raw: Buffer): string {
  return createHash('sha256').update('autopay/session-id/v1').update(raw).digest('hex');
}

export const SESSION_TOKEN_PATTERN = /^aps_[A-Za-z0-9_-]{43}$/;

// ── the hierarchy ───────────────────────────────────────────────────────────

export interface WalletIds {
  readonly walletId: string;
  readonly userId: string;
  readonly address: string;
  readonly chainId: number;
}
export interface SessionIds extends WalletIds {
  readonly sessionId: string;
}

const keyAad = (w: WalletIds) => aad('wallet-key', w.walletId, w.userId, w.address.toLowerCase(), w.chainId);
const passWrapAad = (w: WalletIds) => aad('dek-passphrase', w.walletId, w.userId, w.address.toLowerCase(), w.chainId);
const sessionWrapAad = (s: SessionIds) =>
  aad('dek-session', s.sessionId, s.walletId, s.userId, s.address.toLowerCase(), s.chainId);

export class AutopayCrypto {
  readonly #master: MasterKeyProvider;
  readonly #kdf: { N: number; r: number; p: number };

  constructor(master: MasterKeyProvider, options: { readonly kdf?: { N: number; r: number; p: number } } = {}) {
    this.#master = master;
    this.#kdf = options.kdf ?? DEFAULT_KDF;
  }

  /** Encrypts a new private key under a new DEK, wrapped under (master key ‖ passphrase). Zeroes nothing it was given. */
  async sealWalletKey(privateKey: Buffer, passphrase: string, ids: WalletIds): Promise<WalletKeyRecord> {
    const kdf: KdfParams = { salt: randomBytes(16).toString('base64url'), ...this.#kdf };
    const pdk = await scryptAsync(passphrase, kdf);
    const kek = this.#master.getKey();
    const dek = randomBytes(KEY_BYTES);
    const wrapSalt = randomBytes(16);
    const wrapKey = wrappingKey(kek, pdk, wrapSalt, 'autopay/wrap-passphrase/v2');
    try {
      return {
        version: ENVELOPE_VERSION,
        kekId: kekIdOf(kek),
        kdf,
        wrapSalt,
        wrappedDek: seal(wrapKey, dek, passWrapAad(ids)),
        keyCiphertext: seal(dek, privateKey, keyAad(ids)),
      };
    } finally {
      for (const buffer of [pdk, kek, dek, wrapKey]) buffer.fill(0);
    }
  }

  /**
   * Proves the passphrase (GCM fails otherwise: PASSPHRASE_INVALID) and re-wraps the DEK under a session token, for a
   * new session row. The DEK never leaves this function.
   */
  async wrapForSession(wallet: WalletKeyRecord, passphrase: string, ids: SessionIds, tokenRaw: Buffer): Promise<SessionKeyRecord> {
    return this.#withPassphraseDek(wallet, passphrase, ids, (dek, kek) => {
      const wrapSalt = randomBytes(16);
      const wrapKey = wrappingKey(kek, tokenRaw, wrapSalt, 'autopay/wrap-session/v2');
      try {
        return { wrapSalt, wrappedDek: seal(wrapKey, dek, sessionWrapAad(ids)) };
      } finally {
        wrapKey.fill(0);
      }
    });
  }

  /** The private key, opened with the passphrase (export, withdraw). Zeroed after `use`. */
  async withKeyByPassphrase<T>(wallet: WalletKeyRecord, passphrase: string, ids: WalletIds, use: (key: Buffer) => Promise<T> | T): Promise<T> {
    let dekCopy: Buffer | undefined;
    try {
      dekCopy = await this.#withPassphraseDek(wallet, passphrase, ids, (dek) => Buffer.from(dek));
      return await this.#withKey(wallet, dekCopy, ids, use);
    } finally {
      dekCopy?.fill(0);
    }
  }

  /** The private key, opened with the session token (signing). Zeroed after `use`. */
  async withKeyByToken<T>(
    wallet: WalletKeyRecord,
    session: SessionKeyRecord,
    tokenRaw: Buffer,
    ids: SessionIds,
    use: (key: Buffer) => Promise<T> | T,
  ): Promise<T> {
    if (sessionIdOf(tokenRaw) !== ids.sessionId) throw new AutopayCryptoError('TOKEN_INVALID');
    const kek = this.#checkedKek(wallet);
    const wrapKey = wrappingKey(kek, tokenRaw, session.wrapSalt, 'autopay/wrap-session/v2');
    kek.fill(0);
    let dek: Buffer | undefined;
    try {
      dek = open(wrapKey, session.wrappedDek, sessionWrapAad(ids), 'TOKEN_INVALID');
      wrapKey.fill(0);
      return await this.#withKey(wallet, dek, ids, use);
    } finally {
      wrapKey.fill(0);
      dek?.fill(0);
    }
  }

  /** HMAC key for one-time execution authorizations: needs the master key and the session token. */
  macWithToken(tokenRaw: Buffer, sessionId: string, message: string): string {
    if (sessionIdOf(tokenRaw) !== sessionId) throw new AutopayCryptoError('TOKEN_INVALID');
    const kek = this.#master.getKey();
    const macKey = wrappingKey(kek, tokenRaw, Buffer.from(sessionId, 'utf8'), 'autopay/exec-mac/v2');
    kek.fill(0);
    try {
      return createHmac('sha256', macKey).update(message).digest('hex');
    } finally {
      macKey.fill(0);
    }
  }

  async #withPassphraseDek<T>(
    wallet: WalletKeyRecord,
    passphrase: string,
    ids: WalletIds,
    use: (dek: Buffer, kek: Buffer) => T,
  ): Promise<T> {
    if (wallet.version !== ENVELOPE_VERSION) throw new AutopayCryptoError('UNSUPPORTED_VERSION');
    const pdk = await scryptAsync(passphrase, wallet.kdf);
    const kek = this.#checkedKek(wallet);
    const wrapKey = wrappingKey(kek, pdk, wallet.wrapSalt, 'autopay/wrap-passphrase/v2');
    pdk.fill(0);
    let dek: Buffer | undefined;
    try {
      dek = open(wrapKey, wallet.wrappedDek, passWrapAad(ids), 'PASSPHRASE_INVALID');
      return use(dek, kek);
    } finally {
      for (const buffer of [pdk, kek, wrapKey]) buffer.fill(0);
      dek?.fill(0);
    }
  }

  async #withKey<T>(wallet: WalletKeyRecord, dek: Buffer, ids: WalletIds, use: (key: Buffer) => Promise<T> | T): Promise<T> {
    const key = open(dek, wallet.keyCiphertext, keyAad(ids));
    try {
      return await use(key);
    } finally {
      key.fill(0);
    }
  }

  #checkedKek(wallet: WalletKeyRecord): Buffer {
    if (wallet.version !== ENVELOPE_VERSION) throw new AutopayCryptoError('UNSUPPORTED_VERSION');
    const kek = this.#master.getKey();
    if (!safeEqualHex(kekIdOf(kek), wallet.kekId)) {
      kek.fill(0);
      throw new AutopayCryptoError('KEK_MISMATCH');
    }
    return kek;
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
