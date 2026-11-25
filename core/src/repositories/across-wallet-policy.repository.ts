import { execute, queryOne, transaction } from '../db/index.js';
import { parseAcrossWalletLimits, type AcrossWalletLimits } from '../policy/index.js';

export interface AcrossWalletPolicyStore {
  get(userId: string): AcrossWalletLimits | null;
  update(userId: string, change: (current: AcrossWalletLimits | null) => AcrossWalletLimits): AcrossWalletLimits;
}

/** Cannot collide with a real Ethereum wallet address. */
export const ALL_WALLETS_KEY = '*';

function get(userId: string): AcrossWalletLimits | null {
  const row = queryOne<{ policy_json: string }>(
    'SELECT policy_json FROM user_policy_configs WHERE user_id = ? AND wallet_address = ?',
    [userId, ALL_WALLETS_KEY],
  );
  return row ? parseAcrossWalletLimits(JSON.parse(row.policy_json) as unknown, '<stored across-wallet limits>') : null;
}

export const acrossWalletPolicyStore: AcrossWalletPolicyStore = {
  get,
  update(userId, change) {
    return transaction(() => {
      const limits = change(get(userId));
      execute(
        `INSERT INTO user_policy_configs (user_id, wallet_address, policy_json, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, wallet_address) DO UPDATE SET policy_json = excluded.policy_json, updated_at = excluded.updated_at`,
        [userId, ALL_WALLETS_KEY, JSON.stringify(limits), Date.now()],
      );
      return limits;
    });
  },
};
