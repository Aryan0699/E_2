import Database from 'better-sqlite3-multiple-ciphers';
import type { TransactionHistoryReader } from '../../../src/repositories/policy-usage.repository.js';

/** One test-only table; each transaction is a row. No application migration. */
export function dummyTransactionHistory(): {
  readonly history: TransactionHistoryReader;
  insert(row: { id: string; userId: string; walletAddress: string; chainId: number; asset: string; amount: string; timestampNs: bigint }): void;
  close(): void;
} {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE transaction_history (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, wallet_address TEXT NOT NULL, chain_id INTEGER NOT NULL,
    asset TEXT NOT NULL, amount TEXT NOT NULL, timestamp_ns TEXT NOT NULL
  )`);
  const insert = db.prepare('INSERT INTO transaction_history VALUES (?, ?, ?, ?, ?, ?, ?)');
  // Fixed-width decimal text retains numeric ordering beyond SQLite's signed 64-bit integer range.
  const select = db.prepare('SELECT amount FROM transaction_history WHERE user_id = ? AND wallet_address = ? AND chain_id = ? AND asset = ? AND timestamp_ns >= ? AND timestamp_ns <= ?');
  const selectAcrossWallets = db.prepare('SELECT wallet_address, amount FROM transaction_history WHERE user_id = ? AND chain_id = ? AND asset = ? AND timestamp_ns >= ? AND timestamp_ns <= ?');
  const epochText = (value: bigint) => value.toString().padStart(20, '0');
  return {
    insert: (row) => { insert.run(row.id, row.userId, row.walletAddress.toLowerCase(), row.chainId, row.asset.toLowerCase(), row.amount, epochText(row.timestampNs)); },
    history: {
      sumSince: ({ userId, walletAddress, chainId, asset, fromNs, toNs }) => {
        const rows = select.all(userId, walletAddress.toLowerCase(), chainId, asset.toLowerCase(), epochText(fromNs), epochText(toNs)) as { amount: string }[];
        return rows.reduce((sum, row) => sum + BigInt(row.amount), 0n);
      },
      sumAcrossWalletsSince: ({ userId, chainId, asset, fromNs, toNs }) => {
        const rows = selectAcrossWallets.all(userId, chainId, asset.toLowerCase(), epochText(fromNs), epochText(toNs)) as { wallet_address: string; amount: string }[];
        const totals = new Map<string, bigint>();
        for (const row of rows) totals.set(row.wallet_address, (totals.get(row.wallet_address) ?? 0n) + BigInt(row.amount));
        return [...totals.values()].reduce((sum, amount) => sum + amount, 0n);
      },
    },
    close: () => db.close(),
  };
}
