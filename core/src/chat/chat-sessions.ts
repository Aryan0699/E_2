// chat-sessions.ts
// Chats belong to one user. The server creates the id (clients never choose it) and
// records the owner in agent_sessions.user_id (migration 15). Every chat.* call checks it.

import { randomUUID } from 'node:crypto';
import { execute, query, queryOne, transaction } from '../db/index.js';
import { HttpError } from '../http/errors.js';

/** Create a new chat owned by `userId` and return its id. */
export function createChatSession(userId: string, now: number = Date.now()): string {
  const id = randomUUID();
  execute(
    'INSERT INTO agent_sessions (id, user_id, created_at, updated_at) VALUES (@id, @userId, @now, @now)',
    { id, userId, now },
  );
  return id;
}

/**
 * Throws CHAT_NOT_FOUND unless the chat exists and belongs to `userId`. Same error for
 * both cases, so a user can't probe which chat ids exist.
 */
export function assertChatOwner(chatSessionId: string, userId: string): void {
  const row = queryOne<{ user_id: string | null }>('SELECT user_id FROM agent_sessions WHERE id = ?', [chatSessionId]);
  if (!row || row.user_id !== userId) throw new HttpError(404, 'CHAT_NOT_FOUND', 'Chat not found');
}

export interface ChatSummaryRow {
  readonly id: string;
  readonly title?: string | null;
  /** The chat's first user message of a request that was not cancelled (sanitized, as stored), or null. */
  readonly firstMessage: string | null;
  readonly messageCount: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** A user's chats, most recently active first. */
export function listChatSessions(userId: string, limit: number): ChatSummaryRow[] {
  return query<ChatSummaryRow>(
    // Smart Contract Mode messages live in contract_chat_messages (kept out of agent history): count them too,
    // so a chat that only used Analyze/Deploy still gets a title and a message count.
    `SELECT s.id, s.title,
            COALESCE(
              (SELECT m.content FROM agent_messages m LEFT JOIN agent_runs r ON r.id = m.run_id
                WHERE m.session_id = s.id AND m.role = 'user' AND (r.status IS NULL OR r.status != 'cancelled')
                ORDER BY m.id LIMIT 1),
              (SELECT c.content FROM contract_chat_messages c WHERE c.session_id = s.id AND c.user_id = s.user_id AND c.role = 'user' ORDER BY c.id LIMIT 1)
            ) AS firstMessage,
            (SELECT count(*) FROM agent_messages m WHERE m.session_id = s.id)
              + (SELECT count(*) FROM contract_chat_messages c WHERE c.session_id = s.id AND c.user_id = s.user_id) AS messageCount,
            s.created_at AS createdAt,
            s.updated_at AS updatedAt
       FROM agent_sessions s
      WHERE s.user_id = ?
      ORDER BY s.updated_at DESC, s.created_at DESC
      LIMIT ?`,
    [userId, limit],
  );
}

export function renameChatSession(chatSessionId: string, userId: string, title: string): void {
  const result = execute('UPDATE agent_sessions SET title = ? WHERE id = ? AND user_id = ?', [title, chatSessionId, userId]);
  if (!result.changes) throw new HttpError(404, 'CHAT_NOT_FOUND', 'Chat not found');
}

/**
 * Startup recovery: runs still 'running' were cut off by a crash or kill (nothing can be
 * running before the server has started). Mark them failed and their unfinished steps
 * skipped. 'waiting' runs are left alone; the agent expires them on the next message.
 * Returns how many runs were recovered.
 */
export function recoverInterruptedRuns(now: number = Date.now()): number {
  return transaction(() => {
    execute(
      `UPDATE agent_steps SET status = 'skipped'
        WHERE status = 'pending' AND run_id IN (SELECT id FROM agent_runs WHERE status = 'running' AND workflow_json IS NULL)`,
    );
    return execute(
      `UPDATE agent_runs SET status = 'failed', error = 'interrupted', finished_at = ? WHERE status = 'running' AND workflow_json IS NULL`,
      [now],
    ).changes;
  });
}
