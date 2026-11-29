/**
 * Inspect the encrypted vault (read-only). Plain `sqlite3` cannot open it.
 *
 *   npm run db:query                                  # row counts + all mappings
 *   npm run db:query -- --user u1 --session s1        # filter mappings
 *   npm run db:query -- --table placeholders
 *   npm run db:query -- --sql "SELECT placeholder, value FROM placeholders"
 */
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config/env.js';
import { createVaultContainer } from '../src/container.js';
import { closeDatabase, initDatabase, query } from '../src/db/index.js';
import { createLogger } from '../src/logger/logger.js';
import { MAPPING_TABLES, type MappingTable } from '../src/repositories/vault/index.js';

const { values } = parseArgs({
  options: {
    app: { type: 'boolean', default: false },
    user: { type: 'string', short: 'u' },
    session: { type: 'string', short: 's' },
    wallet: { type: 'string', short: 'w' },
    table: { type: 'string', short: 't' },
    sql: { type: 'string' },
    limit: { type: 'string', default: '200' },
    json: { type: 'boolean', default: false },
  },
  strict: true,
});

function isMappingTable(value: string): value is MappingTable {
  return (MAPPING_TABLES as readonly string[]).includes(value);
}

function print(label: string, rows: readonly object[]): void {
  if (values.json) {
    process.stdout.write(JSON.stringify({ [label]: rows }, null, 2) + '\n');
    return;
  }
  process.stdout.write(`\n${label} (${rows.length})\n`);
  if (rows.length) console.table(rows);
}

function main(): number {
  const config = loadConfig();
  const logger = createLogger(config.log, { service: 'vault-cli', fd: 2 });
  const limit = Number.parseInt(values.limit, 10);
  if (!Number.isInteger(limit) || limit <= 0) {
    logger.error('--limit must be a positive integer');
    return 2;
  }
  if (values.table && !isMappingTable(values.table)) {
    logger.error({ allowed: MAPPING_TABLES }, '--table must be a mapping table');
    return 2;
  }

  if (values.app) {
    if (!values.sql) {
      logger.error('--app requires --sql "<query>"');
      return 2;
    }
    initDatabase({ config, logger, readonly: true });
    try {
      print('query', query(values.sql));
      return 0;
    } catch (error) {
      logger.error({ err: error }, 'app db query failed');
      return 1;
    } finally {
      closeDatabase();
      logger.flush();
    }
  }

  const container = createVaultContainer(config, logger, { readonly: true });
  try {
    const { vault, connector } = container;
    if (values.sql) {
      print('query', vault.queryReadOnly(values.sql));
      return 0;
    }
    const diag = connector.diagnostics();
    print('vault', [{ ...diag, tables: diag.tables.join(','), ...vault.countRows() }]);
    const rows = vault.listMappings({
      ...(values.table && isMappingTable(values.table) ? { table: values.table } : {}),
      ...(values.user ? { userId: values.user } : {}),
      ...(values.session ? { sessionId: values.session } : {}),
      ...(values.wallet ? { walletAddress: values.wallet } : {}),
      limit,
    });
    print('mappings', rows);
    return 0;
  } catch (error) {
    logger.error({ err: error }, 'vault query failed');
    return 1;
  } finally {
    container.close();
    logger.flush();
  }
}

process.exitCode = main();
