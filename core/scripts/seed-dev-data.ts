/**
 * Seed dummy rows into the app database (core/data/app.db) so every DB-backed
 * MCP tool can be tested. Safe to run repeatedly: rows are upserted.
 *
 *   npm run db:seed              # insert / update the dummy rows, then print both tables
 *   npm run db:seed -- --reset   # delete only the rows this script owns
 *
 * DEV ONLY. Never run against a production database.
 */
import { parseArgs } from 'node:util';
import { closeDatabase, execute, query, transaction } from '../src/db/index.js';

// contract_references: names are stored lowercase (lookups lowercase the input).
// Real mainnet addresses, so get_sol_code / get_abi return real data.
const CONTRACTS: ReadonlyArray<{ name: string; address: string; note: string }> = [
  { name: 'usdc', address: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', note: 'proxy (tests implementation fetch)' },
  { name: 'weth', address: '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', note: 'plain contract' },
  { name: 'dai', address: '0x6B175474E89094C44Da98b954EedeAC495271d0F', note: 'plain contract' },
  { name: 'uniswap_v2_router', address: '0x7a250d5630B4cF539739dF2C5dAcb4c659F2488D', note: 'router' },
  { name: 'test_wallet', address: '0x000000000000000000000000000000000000dEaD', note: 'burn address, for build_txn' },
  // Deliberately invalid: should return REFERENCE_DATA_INVALID
  { name: 'broken_contract', address: 'not-an-address', note: 'expects REFERENCE_DATA_INVALID' },
];

// calculator_references: names are case-sensitive and must match [a-zA-Z_][a-zA-Z0-9_]*.
const NUMBERS: ReadonlyArray<{ name: string; value: number; note: string }> = [
  { name: 'a', value: 10, note: '' },
  { name: 'b', value: 5, note: '' },
  { name: 'c', value: 2, note: '' },
  { name: 'zero', value: 0, note: 'division by zero test' },
  { name: 'negative', value: -7.5, note: '' },
  { name: 'eth_price_usd', value: 3200.55, note: '' },
  { name: 'wallet_balance_eth', value: 1.25, note: '' },
  { name: 'Mixed_Case', value: 42, note: 'case-sensitivity test (mixed_case should NOT be found)' },
];

const { values } = parseArgs({ options: { reset: { type: 'boolean', default: false } } });

try {
  const now = Date.now();

  if (values.reset) {
    transaction(() => {
      for (const c of CONTRACTS) execute('DELETE FROM contract_references WHERE name = ?', [c.name]);
      for (const n of NUMBERS) execute('DELETE FROM calculator_references WHERE name = ?', [n.name]);
    });
    console.error('Removed seed rows.');
  } else {
    transaction(() => {
      for (const c of CONTRACTS) {
        execute(
          `INSERT INTO contract_references (name, address, created_at) VALUES (@name, @address, @now)
           ON CONFLICT(name) DO UPDATE SET address = excluded.address`,
          { name: c.name.toLowerCase(), address: c.address, now },
        );
      }
      for (const n of NUMBERS) {
        execute(
          `INSERT INTO calculator_references (name, value, created_at, user_id, session_id) VALUES (@name, @value, @now, @userId, @sessionId)
           ON CONFLICT(user_id, session_id, name) DO UPDATE SET value = excluded.value`,
          { name: n.name, value: n.value, now, userId: 'mcp_check', sessionId: 'mcp_check' },
        );
      }
    });
    console.error(`Seeded ${CONTRACTS.length} contract references and ${NUMBERS.length} calculator values.`);
  }

  console.table(query('SELECT name, address FROM contract_references ORDER BY name'));
  console.table(query('SELECT name, value FROM calculator_references ORDER BY name'));
} finally {
  closeDatabase();
}
