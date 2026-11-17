import { execute, queryOne, transaction } from '../db/index.js';
import { parseUserConfigurables, type UserConfigurables } from '../policy/index.js';

export interface UserPolicyStore {
  get(userId: string): UserConfigurables | null;
  /** Reads, validates through `change`, and writes under one database transaction. */
  update(userId: string, change: (current: UserConfigurables | null) => UserConfigurables): UserConfigurables;
}

interface PolicyRow {
  readonly policy_json: string;
}

function get(userId: string): UserConfigurables | null {
  const row = queryOne<PolicyRow>('SELECT policy_json FROM user_policy_configs WHERE user_id = ?', [userId]);
  return row ? parseUserConfigurables(JSON.parse(row.policy_json) as unknown, '<stored policy>') : null;
}

export const userPolicyStore: UserPolicyStore = {
  get,
  update(userId, change) {
    return transaction(() => {
      const policy = change(get(userId));
      execute(
        `INSERT INTO user_policy_configs (user_id, policy_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET policy_json = excluded.policy_json, updated_at = excluded.updated_at`,
        [userId, JSON.stringify(policy), Date.now()],
      );
      return policy;
    });
  },
};
