import { randomUUID } from 'node:crypto';
import { HttpError } from '../errors.js';

export type UploadMimeType =
  | 'image/png'
  | 'image/jpeg'
  | 'image/webp'
  | 'image/gif'
  | 'application/pdf'
  | 'text/plain'
  | 'text/markdown'
  | 'application/json';

export const MAX_PROMPT_ATTACHMENTS = 4;
export const MAX_SESSION_ATTACHMENTS = 10;
export const MAX_PROMPT_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export interface StoredUpload {
  readonly uploadId: string;
  readonly userId: string;
  readonly chatSessionId?: string;
  readonly filename?: string;
  readonly mimeType: UploadMimeType;
  readonly data: Buffer;
  readonly expiresAt: number;
}

export interface UploadStoreOptions {
  /** How long an upload waits to be attached to a chat message. */
  readonly ttlMs?: number;
  /** Maximum number of attachments allowed in a single chat session. */
  readonly maxPerSession?: number;
  /** Pending uploads one user may hold across all chats. */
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
  readonly #sessionCounts = new Map<string, number>();
  readonly #ttlMs: number;
  readonly #maxPerSession: number;
  readonly #maxPerUser: number;
  readonly #maxTotalBytes: number;
  readonly #now: () => number;
  #totalBytes = 0;

  constructor(options: UploadStoreOptions = {}) {
    this.#ttlMs = options.ttlMs ?? 15 * 60_000;
    this.#maxPerSession = options.maxPerSession ?? MAX_SESSION_ATTACHMENTS;
    this.#maxPerUser = options.maxPerUser ?? 10;
    this.#maxTotalBytes = options.maxTotalBytes ?? 200 * 1024 * 1024;
    this.#now = options.now ?? Date.now;
  }

  put(userId: string, mimeType: UploadMimeType, data: Buffer, chatSessionId?: string, filename?: string): StoredUpload {
    this.#sweep();
    let userCount = 0;
    for (const upload of this.#uploads.values()) if (upload.userId === userId) userCount++;
    if (userCount >= this.#maxPerUser) {
      throw new HttpError(429, 'TOO_MANY_UPLOADS', 'Too many pending uploads; send or wait for them to expire');
    }
    if (this.#totalBytes + data.length > this.#maxTotalBytes) {
      throw new HttpError(503, 'UPLOAD_CAPACITY', 'Upload storage is full; try again shortly');
    }
    if (chatSessionId) {
      const sessionCount = this.#sessionCounts.get(chatSessionId) ?? 0;
      if (sessionCount >= this.#maxPerSession) {
        throw new HttpError(
          429,
          'SESSION_ATTACHMENT_LIMIT',
          `Maximum ${this.#maxPerSession} attachments per session reached`,
        );
      }
      this.#sessionCounts.set(chatSessionId, sessionCount + 1);
    }

    const upload: StoredUpload = {
      uploadId: randomUUID(),
      userId,
      ...(chatSessionId ? { chatSessionId } : {}),
      ...(filename ? { filename } : {}),
      mimeType,
      data,
      expiresAt: this.#now() + this.#ttlMs,
    };
    this.#uploads.set(upload.uploadId, upload);
    this.#totalBytes += data.length;
    this.#expiry.set(upload.uploadId, setTimeout(() => this.#expire(upload), this.#ttlMs).unref());
    return upload;
  }

  /** Remaining uploads in this chat. Consumed attachments still count toward the session limit. */
  remaining(chatSessionId: string): number {
    this.#sweep();
    return Math.max(0, this.#maxPerSession - (this.#sessionCounts.get(chatSessionId) ?? 0));
  }

  /** Release a pending upload from a failed client batch. Already consumed uploads cannot be released. */
  discard(uploadId: string, userId: string, chatSessionId: string): void {
    const upload = this.#uploads.get(uploadId);
    if (upload?.userId === userId && upload.chatSessionId === chatSessionId) this.#expire(upload);
  }

  /**
   * Remove and return an upload for the chat turn that uses it. One-shot, so a
   * file can't be replayed into later turns. Unknown, expired and other users'
   * ids all look the same, so ids can't be probed.
   */
  take(uploadId: string, userId: string, chatSessionId?: string): StoredUpload {
    return this.takeMany([uploadId], userId, chatSessionId)[0]!;
  }

  /**
   * Atomically validate and consume up to MAX_PROMPT_ATTACHMENTS uploads for a single prompt,
   * enforcing the combined byte limit before removing any of them.
   */
  takeMany(
    uploadIds: readonly string[],
    userId: string,
    chatSessionId?: string,
    maxTotalBytes = MAX_PROMPT_ATTACHMENT_BYTES,
  ): StoredUpload[] {
    if (uploadIds.length > MAX_PROMPT_ATTACHMENTS) {
      throw new HttpError(
        400,
        'TOO_MANY_ATTACHMENTS',
        `At most ${MAX_PROMPT_ATTACHMENTS} attachments are allowed per prompt`,
      );
    }

    const now = this.#now();
    const seen = new Set<string>();
    const found: StoredUpload[] = [];
    let totalBytes = 0;

    for (const uploadId of uploadIds) {
      if (seen.has(uploadId)) {
        throw new HttpError(404, 'UPLOAD_NOT_FOUND', 'Upload not found or expired');
      }
      seen.add(uploadId);

      const upload = this.#uploads.get(uploadId);
      if (!upload || upload.userId !== userId || upload.chatSessionId !== chatSessionId || upload.expiresAt <= now) {
        throw new HttpError(404, 'UPLOAD_NOT_FOUND', 'Upload not found or expired');
      }
      totalBytes += upload.data.length;
      if (totalBytes > maxTotalBytes) {
        throw new HttpError(413, 'ATTACHMENTS_TOO_LARGE', 'Total attachment size per prompt is limited to 10 MB');
      }
      found.push(upload);
    }

    for (const upload of found) {
      this.#delete(upload);
    }
    return found;
  }

  #sweep(): void {
    const now = this.#now();
    for (const upload of this.#uploads.values()) if (upload.expiresAt <= now) this.#expire(upload);
  }

  #expire(upload: StoredUpload): void {
    if (!this.#delete(upload)) return;
    if (upload.chatSessionId) {
      const next = (this.#sessionCounts.get(upload.chatSessionId) ?? 1) - 1;
      if (next <= 0) this.#sessionCounts.delete(upload.chatSessionId);
      else this.#sessionCounts.set(upload.chatSessionId, next);
    }
  }

  #delete(upload: StoredUpload): boolean {
    if (!this.#uploads.delete(upload.uploadId)) return false;
    this.#totalBytes -= upload.data.length;
    clearTimeout(this.#expiry.get(upload.uploadId));
    this.#expiry.delete(upload.uploadId);
    return true;
  }
}
