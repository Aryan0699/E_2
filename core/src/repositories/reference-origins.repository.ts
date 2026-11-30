import { execute, queryOne, transaction } from '../db/index.js';
import type { ChatScope } from '../chat/agent-runtime.js';
import type { ReferenceOrigin } from '../transactions/intent-review.js';

export function getReferenceOrigin(scope: ChatScope, reference: string): ReferenceOrigin | undefined {
  const row = queryOne<{ origin_json: string }>(
    'SELECT origin_json FROM reference_origins WHERE user_id = ? AND session_id = ? AND reference = ?',
    [scope.userId, scope.chatSessionId, reference],
  );
  return row ? (JSON.parse(row.origin_json) as ReferenceOrigin) : undefined;
}

export function recordReferenceOrigins(scope: ChatScope, origins: readonly ReferenceOrigin[]): void {
  transaction(() => {
    for (const origin of origins)
      execute(
        `INSERT INTO reference_origins (user_id, session_id, reference, origin_json)
      VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
        [scope.userId, scope.chatSessionId, origin.ref, JSON.stringify(origin)],
      );
  });
}
