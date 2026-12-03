import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { keyProviderFor, type KeyProvider } from '../connectors/sqlcipher/index.js';
import { getConfig } from '../config/env.js';
import { execute, query, queryOne, transaction } from '../db/index.js';
import { HttpError } from '../http/errors.js';
import { MAX_SESSION_ATTACHMENTS, type UploadMimeType } from '../http/services/upload-store.js';

const KEY_SERVICE = 'wallet-agent/attachments/v1';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAX_USER_ATTACHMENT_BYTES = 50 * 1024 * 1024;

export interface ChatAttachmentMeta {
  readonly id: string;
  readonly filename: string;
  readonly mimeType: UploadMimeType;
  readonly sizeBytes: number;
}

export interface StoredAttachmentRecord extends ChatAttachmentMeta {
  readonly userId: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly storageKey: string;
  readonly createdAt: number;
}

export interface AttachmentStoreOptions {
  /** Directory holding encrypted attachment objects. Mode 0700 is enforced. */
  readonly directory: string;
  /** Key provider for AES-256-GCM encryption (defaults to the configured key backend). */
  readonly keyProvider?: KeyProvider;
  readonly now?: () => number;
}

interface AttachmentRow {
  id: string;
  user_id: string;
  session_id: string;
  turn_id: string;
  filename: string;
  mime_type: UploadMimeType;
  size_bytes: number;
  storage_key: string;
  created_at: number;
}

const toMeta = (row: Pick<AttachmentRow, 'id' | 'filename' | 'mime_type' | 'size_bytes'>): ChatAttachmentMeta => ({
  id: row.id,
  filename: row.filename,
  mimeType: row.mime_type,
  sizeBytes: row.size_bytes,
});

const safeStoragePath = (root: string, storageKey: string): string => {
  if (!/^[a-f0-9-]+$/i.test(storageKey)) {
    throw new Error('Invalid attachment storage key');
  }
  return path.join(root, `${storageKey}.enc`);
};

const defaultFilename = (mimeType: UploadMimeType, index: number): string => {
  const ext = mimeType === 'application/pdf'
    ? 'pdf'
    : mimeType === 'image/png'
      ? 'png'
      : mimeType === 'image/jpeg'
        ? 'jpg'
        : mimeType === 'text/plain'
          ? 'txt'
          : mimeType === 'text/markdown'
            ? 'md'
            : mimeType === 'application/json'
              ? 'json'
              : 'bin';
  const base = mimeType.startsWith('image/') ? 'image' : 'document';
  return `${base}-${index + 1}.${ext}`;
};

export function sanitizeFilename(raw: string | undefined, mimeType: UploadMimeType, index = 0): string {
  const trimmed = raw ? path.basename(raw).replace(/[\x00-\x1f\x7f"\\/:*?<>|]+/g, '_').trim() : '';
  if (!trimmed) return defaultFilename(mimeType, index);
  return trimmed.slice(0, 128);
}

/**
 * Encrypted local object store for chat attachments (images and PDFs).
 *
 * Raw bytes are encrypted with AES-256-GCM using a 256-bit key stored in the configured key backend
 * and written to `directory/<storageKey>.enc` with 0600 permissions. Metadata lives in
 * `chat_attachments` (SQLCipher). Failed deletes are queued in `chat_attachment_deletes`
 * for retryable background cleanup.
 */
export class AttachmentStore {
  readonly #dir: string;
  readonly #keyProvider: KeyProvider;
  readonly #now: () => number;
  #cachedKey: Buffer | undefined;
  #dirReady: Promise<void> | undefined;

  constructor(options: AttachmentStoreOptions) {
    this.#dir = path.resolve(options.directory);
    this.#keyProvider = options.keyProvider ?? keyProviderFor(
      { ...getConfig().dbKeys, keyringService: KEY_SERVICE }, this.#dir,
    );
    this.#now = options.now ?? Date.now;
  }

  #ensureDir(): Promise<void> {
    this.#dirReady ??= mkdir(this.#dir, { recursive: true, mode: 0o700 }).then(() => undefined);
    return this.#dirReady;
  }

  #getKey(): Buffer {
    if (!this.#cachedKey) {
      this.#cachedKey = this.#keyProvider.getOrCreateKey({ allowCreate: true });
      if (this.#cachedKey.length !== 32) {
        throw new Error('Attachment encryption key must be 32 bytes');
      }
    }
    return this.#cachedKey;
  }

  #encrypt(plaintext: Buffer): Buffer {
    const key = this.#getKey();
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, ciphertext]);
  }

  #decrypt(payload: Buffer): Buffer {
    if (payload.length < IV_BYTES + TAG_BYTES) {
      throw new Error('Corrupt encrypted attachment payload');
    }
    const key = this.#getKey();
    const iv = payload.subarray(0, IV_BYTES);
    const tag = payload.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const ciphertext = payload.subarray(IV_BYTES + TAG_BYTES);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }

  /**
   * Encrypt and write attachment blobs in parallel, then record their metadata atomically.
   * If the database write fails, any newly written files are removed immediately.
   */
  async saveTurnAttachments(input: {
    readonly userId: string;
    readonly chatSessionId: string;
    readonly turnId: string;
    readonly items: readonly {
      readonly filename?: string;
      readonly mimeType: UploadMimeType;
      readonly data: Buffer;
    }[];
  }): Promise<ChatAttachmentMeta[]> {
    if (input.items.length === 0) return [];
    await this.#ensureDir();
    const createdAt = this.#now();

    const prepared = input.items.map((item, index) => {
      const id = randomUUID();
      const storageKey = randomUUID();
      const filename = sanitizeFilename(item.filename, item.mimeType, index);
      return {
        id,
        storageKey,
        filename,
        mimeType: item.mimeType,
        sizeBytes: item.data.length,
        encrypted: this.#encrypt(item.data),
      };
    });

    // Until metadata commits, a restart should discard every object from this batch.
    transaction(() => {
      for (const entry of prepared) {
        execute('INSERT INTO chat_attachment_deletes (storage_key, created_at) VALUES (?, ?)', [entry.storageKey, createdAt]);
      }
    });

    try {
      const writes = await Promise.allSettled(
        prepared.map((entry) => writeFile(safeStoragePath(this.#dir, entry.storageKey), entry.encrypted,
          { mode: 0o600, flag: 'wx', flush: true })),
      );
      for (const result of writes) if (result.status === 'rejected') throw result.reason;

      transaction(() => {
        const usage = queryOne<{ session_count: number; user_bytes: number }>(
          `SELECT COUNT(CASE WHEN session_id = ? THEN 1 END) AS session_count,
                  COALESCE(SUM(size_bytes), 0) AS user_bytes
             FROM chat_attachments WHERE user_id = ?`,
          [input.chatSessionId, input.userId],
        )!;
        if (usage.session_count + prepared.length > MAX_SESSION_ATTACHMENTS) {
          throw new HttpError(429, 'SESSION_ATTACHMENT_LIMIT', `Maximum ${MAX_SESSION_ATTACHMENTS} attachments per chat reached`);
        }
        const bytes = prepared.reduce((sum, entry) => sum + entry.sizeBytes, 0);
        if (usage.user_bytes + bytes > MAX_USER_ATTACHMENT_BYTES) {
          throw new HttpError(429, 'USER_ATTACHMENT_STORAGE_LIMIT', 'Your saved attachments have reached the 50 MB storage limit');
        }
        for (const entry of prepared) {
          execute(
            `INSERT INTO chat_attachments (
              id, user_id, session_id, turn_id, filename, mime_type, size_bytes, storage_key, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              entry.id,
              input.userId,
              input.chatSessionId,
              input.turnId,
              entry.filename,
              entry.mimeType,
              entry.sizeBytes,
              entry.storageKey,
              createdAt,
            ],
          );
          execute('DELETE FROM chat_attachment_deletes WHERE storage_key = ?', [entry.storageKey]);
        }
      });
    } catch (error) {
      // Keep the durable records if immediate cleanup cannot finish.
      await this.scheduleDelete(prepared.map((entry) => entry.storageKey)).catch(() => undefined);
      throw error;
    }

    return prepared.map((entry) => ({
      id: entry.id,
      filename: entry.filename,
      mimeType: entry.mimeType,
      sizeBytes: entry.sizeBytes,
    }));
  }

  /** List attachment metadata for a set of turns in one indexed query. */
  listByTurns(userId: string, chatSessionId: string, turnIds: readonly string[]): Map<string, ChatAttachmentMeta[]> {
    const byTurn = new Map<string, ChatAttachmentMeta[]>();
    if (turnIds.length === 0) return byTurn;
    const rows = query<Pick<AttachmentRow, 'id' | 'turn_id' | 'filename' | 'mime_type' | 'size_bytes'>>(
      `SELECT id, turn_id, filename, mime_type, size_bytes
         FROM chat_attachments
        WHERE user_id = ?
          AND session_id = ?
          AND turn_id IN (SELECT value FROM json_each(?))
        ORDER BY created_at ASC, id ASC`,
      [userId, chatSessionId, JSON.stringify(turnIds)],
    );
    for (const row of rows) {
      const list = byTurn.get(row.turn_id) ?? [];
      list.push(toMeta(row));
      byTurn.set(row.turn_id, list);
    }
    return byTurn;
  }

  /** Load and decrypt an attachment owned by `userId`, or null if missing/not owned. */
  async readForUser(attachmentId: string, userId: string): Promise<{ meta: ChatAttachmentMeta; data: Buffer } | null> {
    const row = queryOne<AttachmentRow>(
      'SELECT * FROM chat_attachments WHERE id = ? AND user_id = ?',
      [attachmentId, userId],
    );
    if (!row) return null;
    const encrypted = await readFile(safeStoragePath(this.#dir, row.storage_key));
    return { meta: toMeta(row), data: this.#decrypt(encrypted) };
  }

  /**
   * Attempt async file deletion for the given storage keys. Any key that cannot be deleted
   * is queued in `chat_attachment_deletes` for retryable cleanup.
   */
  scheduleDelete(storageKeys: readonly string[]): Promise<void> {
    if (storageKeys.length === 0) return Promise.resolve();
    return this.#deleteKeys(storageKeys);
  }

  /** Retry any pending file deletions recorded from earlier failures. */
  async flushPendingDeletes(): Promise<number> {
    const rows = query<{ storage_key: string }>('SELECT storage_key FROM chat_attachment_deletes');
    if (rows.length === 0) return 0;
    let deleted = 0;
    await Promise.all(
      rows.map(async (row) => {
        if (await this.#unlinkSafe(row.storage_key)) {
          execute('DELETE FROM chat_attachment_deletes WHERE storage_key = ?', [row.storage_key]);
          deleted++;
        } else {
          execute('UPDATE chat_attachment_deletes SET attempts = attempts + 1 WHERE storage_key = ?', [row.storage_key]);
        }
      }),
    );
    return deleted;
  }

  async #deleteKeys(storageKeys: readonly string[]): Promise<void> {
    const now = this.#now();
    await Promise.all(
      storageKeys.map(async (key) => {
        if (await this.#unlinkSafe(key)) {
          execute('DELETE FROM chat_attachment_deletes WHERE storage_key = ?', [key]);
        } else {
          execute(
            `INSERT INTO chat_attachment_deletes (storage_key, attempts, created_at)
             VALUES (?, 1, ?)
             ON CONFLICT(storage_key) DO UPDATE SET attempts = attempts + 1`,
            [key, now],
          );
        }
      }),
    );
  }

  async #unlinkSafe(storageKey: string): Promise<boolean> {
    try {
      await unlink(safeStoragePath(this.#dir, storageKey));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      return false;
    }
  }
}
