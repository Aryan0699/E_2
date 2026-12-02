import type { RequestHandler } from 'express';
import { z } from 'zod';
import { HttpError } from '../errors.js';
import type { UploadMimeType, UploadStore } from '../services/upload-store.js';

export interface UploadControllerDeps {
  readonly uploads: UploadStore;
  readonly assertChatOwner?: (chatSessionId: string, userId: string) => void;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const TEXT_MIME_BY_EXT: Readonly<Record<string, Extract<UploadMimeType, 'text/plain' | 'text/markdown' | 'application/json'>>> = {
  txt: 'text/plain',
  md: 'text/markdown',
  json: 'application/json',
};
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

/**
 * Identify the file from its first bytes, never from the client's Content-Type,
 * which can be anything. Returns null for anything that isn't an allowed binary type.
 */
export function sniffFileType(data: Buffer): UploadMimeType | null {
  if (data.length >= 8 && data.subarray(0, 8).equals(PNG_SIGNATURE)) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 12 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  if (data.length >= 6 && ['GIF87a', 'GIF89a'].includes(data.toString('ascii', 0, 6))) return 'image/gif';
  if (data.length >= 5 && data.toString('ascii', 0, 5) === '%PDF-') return 'application/pdf';
  return null;
}

/**
 * Validate UTF-8 text attachments (.txt, .md, .json) by extension and content.
 * JSON files must parse cleanly with JSON.parse.
 */
function sniffTextFileType(
  data: Buffer,
  filename: string | undefined,
): Extract<UploadMimeType, 'text/plain' | 'text/markdown' | 'application/json'> | null {
  if (!filename) return null;
  const ext = /\.([a-z0-9]+)$/i.exec(filename.trim())?.[1]?.toLowerCase();
  const mimeType = ext ? TEXT_MIME_BY_EXT[ext] : undefined;
  if (!mimeType) return null;

  let text: string;
  try {
    text = utf8Decoder.decode(data);
  } catch {
    return null;
  }
  if (text.includes('\0')) return null;

  if (mimeType === 'application/json') {
    try {
      JSON.parse(text);
    } catch {
      throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Invalid JSON file');
    }
  }
  return mimeType;
}

export function createUploadController({ uploads, assertChatOwner }: UploadControllerDeps) {
  const ownedChat = (value: unknown, userId: string): string => {
    const chat = z.uuid().safeParse(value);
    if (!chat.success) throw new HttpError(400, 'INVALID_CHAT_ID', 'A valid chat ID is required');
    assertChatOwner?.(chat.data, userId);
    return chat.data;
  };

  /**
   * Body is the raw file bytes (fetch(url, { method: 'POST', body: file })).
   * Returns an uploadId the client then puts in its chat message over the WebSocket.
   */
  const upload: RequestHandler = (req, res) => {
    const body: unknown = req.body;
    if (!Buffer.isBuffer(body) || body.length === 0) {
      throw new HttpError(400, 'EMPTY_UPLOAD', 'Send the file bytes as the request body');
    }
    const rawFilename = typeof req.headers['x-filename'] === 'string'
      ? req.headers['x-filename']
      : typeof req.query['filename'] === 'string'
        ? req.query['filename']
        : undefined;
    const mimeType = sniffFileType(body) ?? sniffTextFileType(body, rawFilename);
    if (!mimeType) {
      throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Only PNG, JPEG, WebP, GIF images and PDF, TXT, MD, JSON files are accepted');
    }

    const userId = req.auth!.session.userId;
    const chatSessionId = req.query['chatSessionId'];
    let scope: string | undefined;
    if (chatSessionId !== undefined || assertChatOwner) {
      const chat = ownedChat(chatSessionId, userId);
      if (mimeType === 'image/gif' || mimeType === 'image/webp') {
        throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Attach a PNG, JPEG, PDF, TXT, MD, or JSON file');
      }
      scope = chat;
    }
    const stored = uploads.put(userId, mimeType, body, scope, rawFilename);
    res.status(201).json({
      uploadId: stored.uploadId,
      mimeType: stored.mimeType,
      size: stored.data.length,
      expiresAt: stored.expiresAt,
    });
  };

  const capacity: RequestHandler = (req, res) => {
    if (!assertChatOwner) throw new HttpError(503, 'CHAT_SCOPE_UNAVAILABLE');
    const chatSessionId = ownedChat(req.query['chatSessionId'], req.auth!.session.userId);
    res.set('Cache-Control', 'no-store');
    res.json({ remaining: uploads.remaining(chatSessionId) });
  };

  const discard: RequestHandler = (req, res) => {
    if (!assertChatOwner) throw new HttpError(503, 'CHAT_SCOPE_UNAVAILABLE');
    const chatSessionId = ownedChat(req.query['chatSessionId'], req.auth!.session.userId);
    const uploadId = z.uuid().parse(req.params['uploadId']);
    uploads.discard(uploadId, req.auth!.session.userId, chatSessionId);
    res.status(204).end();
  };

  return { upload, capacity, discard };
}
