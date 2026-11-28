import { randomUUID } from 'node:crypto';
import { HttpError } from '../errors.js';

export type UploadMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | 'application/pdf';

export interface StoredUpload {
  readonly uploadId: string;
  readonly userId: string;
  readonly chatSessionId?: string;
  readonly mimeType: UploadMimeType;
  readonly data: Buffer;
  readonly expiresAt: number;
}

export interface UploadStoreOptions {
  /** How long an upload waits to be attached to a chat message. */
  readonly ttlMs?: number;
  /** Pending uploads one user may hold at once. */
  readonly maxPerUser?: number;
  /** Total bytes held in memory across all users. */
  readonly maxTotalBytes?: number;
  readonly now?: () => number;
}

/**
 * Holds uploaded files (images, PDFs) until a chat message (sent over the WebSocket) refers
 * to them by uploadId. In memory with a TTL, and bound to the uploader: one
 * user can never attach another user's file.
 */
export class UploadStore {
  readonly #uploads = new Map<string, StoredUpload>();
  readonly #expiry = new Map<string, NodeJS.Timeout>();
  readonly #ttlMs: number;
  readonly #maxPerUser: number;
  readonly #maxTotalBytes: number;
  readonly #now: () => number;
  #totalBytes = 0;

  constructor(options: UploadStoreOptions = {}) {
    this.#ttlMs = options.ttlMs ?? 15 * 60_000;
    this.#maxPerUser = options.maxPerUser ?? 10;
    this.#maxTotalBytes = options.maxTotalBytes ?? 200 * 1024 * 1024;
    this.#now = options.now ?? Date.now;
  }

  put(userId: string, mimeType: UploadMimeType, data: Buffer, chatSessionId?: string): StoredUpload {
    this.#sweep();
    let userCount = 0;
    for (const upload of this.#uploads.values()) if (upload.userId === userId) userCount += 1;
    if (userCount >= this.#maxPerUser) {
      throw new HttpError(429, 'TOO_MANY_UPLOADS', 'Too many pending uploads; send or wait for them to expire');
    }
    if (this.#totalBytes + data.length > this.#maxTotalBytes) {
      throw new HttpError(503, 'UPLOAD_CAPACITY', 'Upload storage is full; try again shortly');
    }

    const upload: StoredUpload = {
      uploadId: randomUUID(),
      userId,
      ...(chatSessionId ? { chatSessionId } : {}),
      mimeType,
      data,
      expiresAt: this.#now() + this.#ttlMs,
    };
    this.#uploads.set(upload.uploadId, upload);
    this.#totalBytes += data.length;
    this.#expiry.set(upload.uploadId, setTimeout(() => this.#delete(upload), this.#ttlMs).unref());
    return upload;
  }

  /**
   * Remove and return an upload for the chat turn that uses it. One-shot, so a
   * file can't be replayed into later turns. Unknown, expired and other users'
   * ids all look the same, so ids can't be probed.
   */
  take(uploadId: string, userId: string, chatSessionId?: string): StoredUpload {
    const upload = this.#uploads.get(uploadId);
    if (!upload || upload.userId !== userId || upload.chatSessionId !== chatSessionId || upload.expiresAt <= this.#now()) {
      throw new HttpError(404, 'UPLOAD_NOT_FOUND', 'Upload not found or expired');
    }
    this.#delete(upload);
    return upload;
  }

  #sweep(): void {
    const now = this.#now();
    for (const upload of this.#uploads.values()) if (upload.expiresAt <= now) this.#delete(upload);
  }

  #delete(upload: StoredUpload): void {
    if (!this.#uploads.delete(upload.uploadId)) return;
    this.#totalBytes -= upload.data.length;
    clearTimeout(this.#expiry.get(upload.uploadId));
    this.#expiry.delete(upload.uploadId);
  }
}
