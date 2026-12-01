// titles.ts
// Short titles the model writes for a chat and for each transaction ticket. Stored sanitized:
// placeholders such as <Contact_1> stay as they are and are restored for the owner on read.

import { execute } from '../db/index.js';

export const MAX_TITLE_CHARS = 60;

/**
 * One line, no control characters or markup, at most 60 characters. Null when nothing usable
 * is left, so a bad or empty model value is ignored rather than shown.
 */
export function cleanTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f]/g, ' ')
    .replace(/[`*#]/g, '') // markdown marks; '_' stays, placeholders use it
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'\u201c\u201d\u2018\u2019]+|["'\u201c\u201d\u2018\u2019.]+$/g, '')
    .trim();
  if (!text) return null;
  return text.length > MAX_TITLE_CHARS ? `${text.slice(0, MAX_TITLE_CHARS - 1).trimEnd()}…` : text;
}

/** Where titles are saved; the database in production, stubs in tests. */
export interface TitleStore {
  /** Sets the chat title only when it has none, so a user's rename is never overwritten. */
  setChatTitleIfEmpty(chatSessionId: string, userId: string, title: string): boolean;
  saveTicketTitle(userId: string, ticketId: string, title: string): void;
}

export const dbTitleStore: TitleStore = {
  setChatTitleIfEmpty(chatSessionId, userId, title) {
    return execute('UPDATE agent_sessions SET title = ? WHERE id = ? AND user_id = ? AND title IS NULL',
      [title, chatSessionId, userId]).changes > 0;
  },
  saveTicketTitle(userId, ticketId, title) {
    execute(
      `INSERT INTO ticket_titles (ticket_id, user_id, title, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(ticket_id) DO NOTHING`,
      [ticketId, userId, title, Date.now()],
    );
  },
};
