import Database from 'better-sqlite3-multiple-ciphers';
import type { TransactionHistoryReader } from '../../../src/repositories/policy-usage.repository.js';

/** One test-only table; each transaction is a row. No application migration. */
export function dummyTransactionHistory(): {
  readonly history: TransactionHistoryReader;
  insert(row: { id: string; userId: string; walletId: string; chainId: number; asset: string; amount: string; timestampNs: bigint }): void;
  close(): void;
} {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE transaction_history (
    id TEXT PRIMARY KEY, user_id TEXT NOT NULL, wallet_id TEXT NOT NULL, chain_id INTEGER NOT NULL,
    asset TEXT NOT NULL, amount TEXT NOT NULL, timestamp_ns TEXT NOT NULL
  )`);
  const insert = db.prepare('INSERT INTO transaction_history VALUES (?, ?, ?, ?, ?, ?, ?)');
  // Fixed-width decimal text retains numeric ordering beyond SQLite's signed 64-bit integer range.
  const select = db.prepare('SELECT amount FROM transaction_history WHERE user_id = ? AND wallet_id = ? AND chain_id = ? AND asset = ? AND timestamp_ns >= ? AND timestamp_ns <= ?');
  const epochText = (value: bigint) => value.toString().padStart(20, '0');
  return {
    insert: (row) => { insert.run(row.id, row.userId, row.walletId.toLowerCase(), row.chainId, row.asset.toLowerCase(), row.amount, epochText(row.timestampNs)); },
    history: {
      sumSince: ({ userId, walletId, chainId, asset, fromNs, toNs }) => {
        const rows = select.all(userId, walletId.toLowerCase(), chainId, asset.toLowerCase(), epochText(fromNs), epochText(toNs)) as { amount: string }[];
        return rows.reduce((sum, row) => sum + BigInt(row.amount), 0n);
      },
    },
    close: () => db.close(),
  };
}
