import { execute, query, queryOne, transaction } from '../db/index.js';
import { parseUserConfigurables, type UserConfigurables } from '../policy/index.js';

export interface UserPolicyStore {
  get(userId: string, walletAddress: string): UserConfigurables | null;
  listForUser(userId: string): readonly { walletAddress: string; policy: UserConfigurables }[];
  /** Reads, validates through `change`, and writes under one database transaction. */
  update(userId: string, walletAddress: string, change: (current: UserConfigurables | null) => UserConfigurables): UserConfigurables;
}

interface PolicyRow {
  readonly policy_json: string;
}

interface WalletPolicyRow extends PolicyRow {
  readonly wallet_address: string;
}

function get(userId: string, walletAddress: string): UserConfigurables | null {
  const row = queryOne<PolicyRow>('SELECT policy_json FROM user_policy_configs WHERE user_id = ? AND wallet_address = ?', [userId, walletAddress.toLowerCase()]);
  return row ? parseUserConfigurables(JSON.parse(row.policy_json) as unknown, '<stored policy>') : null;
}

export const userPolicyStore: UserPolicyStore = {
  get,
  listForUser(userId) {
    return query<WalletPolicyRow>(
      "SELECT wallet_address, policy_json FROM user_policy_configs WHERE user_id = ? AND wallet_address <> '*' ORDER BY wallet_address",
      [userId],
    ).map((row) => ({
      walletAddress: row.wallet_address,
      policy: parseUserConfigurables(JSON.parse(row.policy_json) as unknown, '<stored policy>'),
    }));
  },
  update(userId, walletAddress, change) {
    return transaction(() => {
      const policy = change(get(userId, walletAddress));
      execute(
        `INSERT INTO user_policy_configs (user_id, wallet_address, policy_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, wallet_address) DO UPDATE SET policy_json = excluded.policy_json, updated_at = excluded.updated_at`,
        [userId, walletAddress.toLowerCase(), JSON.stringify(policy), Date.now()],
      );
      return policy;
    });
  },
};
