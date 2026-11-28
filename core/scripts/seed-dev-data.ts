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
import { formatCalcArg } from '../src/chat/reference-gate.js';
import { getConfig } from '../src/config/env.js';
import { createVaultContainer } from '../src/container.js';
import { closeDatabase, execute, initDatabase, query, transaction } from '../src/db/index.js';
import { getLogger } from '../src/logger/logger.js';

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

const NUMBERS: ReadonlyArray<{ placeholder: string; value: number; note: string }> = [
  { placeholder: '<Placeholder_Number1>', value: 10, note: '' },
  { placeholder: '<Placeholder_Number2>', value: 5, note: '' },
  { placeholder: '<Placeholder_Number3>', value: 2, note: '' },
  { placeholder: '<Placeholder_Number4>', value: 0, note: 'division by zero test' },
  { placeholder: '<Placeholder_Number5>', value: -7.5, note: '' },
  { placeholder: '<Placeholder_Number6>', value: 3200.55, note: '' },
  { placeholder: '<Placeholder_Number7>', value: 1.25, note: '' },
  { placeholder: '<Placeholder_Number8>', value: 42, note: '' },
];

const SEED_USER_ID = 'mcp_check';
const SEED_SESSION_ID = 'mcp_check';

const { values } = parseArgs({ options: { reset: { type: 'boolean', default: false } } });

const config = getConfig();
const logger = getLogger();
const vaultContainer = createVaultContainer(config, logger);
initDatabase({ config, logger, vault: vaultContainer.vault });

try {
  const now = Date.now();

  if (values.reset) {
    transaction(() => {
      for (const c of CONTRACTS) execute('DELETE FROM contract_references WHERE name = ?', [c.name]);
    });
    vaultContainer.connector.db
      .prepare('DELETE FROM placeholders WHERE user_id = ? AND session_id = ?')
      .run(SEED_USER_ID, SEED_SESSION_ID);
    vaultContainer.connector.db
      .prepare('DELETE FROM session_placeholder_counters WHERE user_id = ? AND session_id = ?')
      .run(SEED_USER_ID, SEED_SESSION_ID);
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
    });
    vaultContainer.vault.importPlaceholders(
      NUMBERS.map((n) => ({
        userId: SEED_USER_ID,
        sessionId: SEED_SESSION_ID,
        placeholder: n.placeholder,
        value: formatCalcArg(n.value)!,
      })),
    );
    console.error(`Seeded ${CONTRACTS.length} contract references and ${NUMBERS.length} vault number placeholders.`);
  }

  console.table(query('SELECT name, address FROM contract_references ORDER BY name'));
  console.table(
    vaultContainer.vault
      .listMappings({ userId: SEED_USER_ID, sessionId: SEED_SESSION_ID, limit: 100 })
      .map((r) => ({ placeholder: r.placeholder_name, value: r.placeholder_value, source: r.source })),
  );
} finally {
  vaultContainer.close();
  closeDatabase();
}
