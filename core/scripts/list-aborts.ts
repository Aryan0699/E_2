/**
 * List MCP tool calls that were aborted (client cancel or closed connection),
 * as recorded in the tool_aborts table of the encrypted app database.
 * Opens the database read-only.
 *
 *   npm run aborts:list                              # newest 50 aborts
 *   npm run aborts:list -- --tool reference_calculator
 *   npm run aborts:list -- --limit 200 --json
 *
 * Only tools registered with `usesDb: true` are stored here; aborts of the other
 * tools are printed to the server's stderr as `tool_aborted` lines only.
 */
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config/env.js';
import { closeDatabase, initDatabase, queryOne } from '../src/db/index.js';
import { createLogger } from '../src/logger/logger.js';
import { listToolAborts } from '../src/repositories/tool-aborts.repository.js';

const { values } = parseArgs({
  options: {
    tool: { type: 'string', short: 't' },
    limit: { type: 'string', default: '50' },
    json: { type: 'boolean', default: false },
  },
  strict: true,
});

function main(): number {
  const config = loadConfig();
  const logger = createLogger(config.log, { service: 'aborts-cli', fd: 2 });
  const limit = Number.parseInt(values.limit, 10);
  if (!Number.isInteger(limit) || limit <= 0 || limit > 500) {
    logger.error('--limit must be an integer from 1 to 500');
    return 2;
  }

  initDatabase({ config, logger, readonly: true });
  try {
    // Read-only mode applies no migrations. The server opens the database (and runs migration v6)
    // the first time a database tool is called, so until then the table does not exist: nothing was aborted.
    const table = queryOne<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'tool_aborts'",
    );
    if (!table) {
      logger.warn('tool_aborts does not exist yet: no database tool has run since migration v6 was added');
      process.stdout.write('\ntool_aborts (0)\n');
      return 0;
    }

    const rows = listToolAborts({ ...(values.tool ? { tool: values.tool } : {}), limit });
    if (values.json) {
      process.stdout.write(JSON.stringify({ aborts: rows }, null, 2) + '\n');
      return 0;
    }
    process.stdout.write(`\ntool_aborts (${rows.length})${values.tool ? ` for ${values.tool}` : ''}\n`);
    if (rows.length) {
      console.table(rows.map((r) => ({
        id: r.id,
        tool: r.tool,
        requestId: r.requestId ?? '',
        durationMs: r.durationMs,
        abortedAt: new Date(r.abortedAt).toISOString(),
        reason: r.reason ?? '',
      })));
    }
    return 0;
  } finally {
    closeDatabase();
  }
}

process.exitCode = main();
