// policy.ts — development: see and set users' spending policies in the app DB without the UI.
//
//   npm run policy                                   every account → wallets → saved policy (amounts in ETH)
//   npm run policy -- --username alice               one account
//   npm run policy -- --username alice --set         save a test policy for the account's first wallet:
//                                                    send ETH/tokens on SIMULATOR_CHAIN_ID, ≤ 1 ETH per tx, gas ≤ 0.01 ETH
//   npm run policy -- --username alice --set --eth 2 --gas 0.02 [--wallet 0x…] [--chain 31337]
//
// --set goes through the same service as PUT /policy, so the same validation applies. The DB is encrypted
// (SQLCipher, key in the OS keyring): this script, not the sqlite3 CLI, is the way to read it.
// Development only.

import { parseArgs } from 'node:util';
import { formatEther, parseEther } from 'viem';

import { loadConfig } from '../src/config/env.js';
import { closeDatabase, initDatabase, query } from '../src/db/index.js';
import { createPolicyService } from '../src/http/services/policy.service.js';
import { createLogger, setLogger } from '../src/logger/logger.js';
import { acrossWalletPolicyStore } from '../src/repositories/across-wallet-policy.repository.js';
import { userPolicyStore } from '../src/repositories/user-policy.repository.js';

const { values } = parseArgs({
  options: {
    username: { type: 'string' },
    wallet: { type: 'string' },
    set: { type: 'boolean', default: false },
    eth: { type: 'string', default: '1' },
    gas: { type: 'string', default: '0.01' },
    chain: { type: 'string' },
  },
});

const out = (line = '') => process.stdout.write(`${line}\n`);

/** Wei strings → ETH for native limits; token limits stay in their smallest unit. */
function readable(policy: Record<string, unknown>): Record<string, unknown> {
  const convert = (rows: unknown) =>
    Array.isArray(rows)
      ? rows.map((row: { asset?: string; amount: string; chainId: number }) =>
          row.asset === undefined || row.asset === 'native'
            ? `${row.chainId}: ${formatEther(BigInt(row.amount))} ETH${row.asset ? '' : ' (gas)'}`
            : `${row.chainId}: ${row.amount} of ${row.asset}`,
        )
      : rows;
  return Object.fromEntries(Object.entries(policy).map(([key, value]) => [key, Array.isArray(value) && key !== 'supportedOperations' && key !== 'allowedChains' ? convert(value) : value]));
}

function main(): number {
  const config = loadConfig();
  setLogger(createLogger({ ...config.log, level: 'error' }, { service: 'policy-cli', fd: 2 }));
  initDatabase();
  try {
    const users = query<{ userId: string; username: string }>(
      `SELECT user_id AS userId, username FROM users ${values.username ? 'WHERE username = ?' : ''} ORDER BY created_at`,
      values.username ? [values.username] : [],
    );
    if (!users.length) {
      out(values.username ? `No account "${values.username}" (usernames are case-sensitive).` : 'No accounts yet: sign up in the app.');
      return values.username ? 2 : 0;
    }

    if (values.set) {
      const user = users[0]!;
      const wallets = query<{ address: string }>('SELECT address FROM user_wallets WHERE user_id = ? ORDER BY created_at', [user.userId]).map((w) => w.address);
      const wallet = (values.wallet ?? wallets[0])?.toLowerCase();
      if (!wallet || !wallets.includes(wallet)) {
        out(wallets.length ? `Use one of: ${wallets.join(', ')}` : 'This account has no wallet yet: sign in once in the app.');
        return 2;
      }
      const chainId = Number(values.chain ?? config.simulator.chainId ?? 31337);
      const result = createPolicyService(userPolicyStore, acrossWalletPolicyStore).update(user.userId, wallet, {
        supportedOperations: ['native_transfer', 'erc20_transfer'],
        allowedChains: [chainId],
        maximumTransactionAmounts: [{ chainId, asset: 'native', amount: parseEther(values.eth).toString() }],
        maximumPromptAmounts: [],
        maximumGasCosts: [{ chainId, amount: parseEther(values.gas).toString() }],
        dailySpendingLimits: [],
        monthlySpendingLimits: [],
      });
      if (!result.success) {
        out(`Refused (${result.policyId}): ${result.reason}`);
        return 1;
      }
      out(`Saved for ${user.username} / ${wallet}.\n`);
    }

    for (const user of users) {
      out(`${user.username}  (userId ${user.userId})`);
      const wallets = query<{ address: string }>('SELECT address FROM user_wallets WHERE user_id = ? ORDER BY created_at', [user.userId]);
      if (!wallets.length) out('  no wallet linked yet');
      const rows = query<{ walletId: string; json: string; updatedAt: number }>(
        'SELECT wallet_id AS walletId, policy_json AS json, updated_at AS updatedAt FROM user_policy_configs WHERE user_id = ? ORDER BY wallet_id',
        [user.userId],
      );
      for (const { address } of wallets) {
        const row = rows.find((r) => r.walletId === address);
        out(`  wallet ${address}`);
        if (!row) {
          out('    no policy → every transaction is refused (POLICY_NOT_CONFIGURED)');
          continue;
        }
        const { version: _v, autopay: _a, ...policy } = JSON.parse(row.json) as Record<string, unknown>;
        out(`    saved ${new Date(row.updatedAt).toLocaleString()}`);
        for (const [key, value] of Object.entries(readable(policy))) out(`    ${key}: ${JSON.stringify(value)}`);
      }
      const across = rows.find((r) => r.walletId === '*');
      if (across) {
        const { version: _v, ...limits } = JSON.parse(across.json) as Record<string, unknown>;
        out('  across all wallets');
        for (const [key, value] of Object.entries(readable(limits))) out(`    ${key}: ${JSON.stringify(value)}`);
      }
      out();
    }
    return 0;
  } finally {
    closeDatabase();
  }
}

try {
  process.exit(main());
} catch (error) {
  // e.g. --eth -1: the policy schema refuses it before anything is saved.
  const issues = (error as { issues?: { path: unknown[]; message: string }[] }).issues;
  out(`Not saved: ${issues ? issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') : error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
