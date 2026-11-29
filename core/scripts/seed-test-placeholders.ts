/**
 * DEV ONLY. Stores test <Placeholder_NumberN> placeholders in the firewall vault for one user + session,
 * so reference_calculator can be tried in MCP Inspector without running a chat message
 * through the input firewall. Uses VaultRepository.resolveMappings(), the same write path
 * the firewall uses, so names come from the vault's own per-session counter.
 *
 * Creates data/firewall_vault.db (and its OS-keyring key) if it does not exist yet.
 *
 *   npm run vault:seed-test -- --user test_user --session test_session
 *   npm run vault:seed-test -- --user test_user --session test_session --values "10;5;1,000;2.5"
 *
 * Values are separated by ';' so a thousands separator ("1,000") stays part of one value.
 *
 * Then start the server with the same identity:
 *   npx @modelcontextprotocol/inspector -e MCP_HOST_USER_ID=test_user -e MCP_HOST_SESSION_ID=test_session \
 *     node --env-file-if-exists=.env --import tsx src/mcp/server.ts
 */
import { parseArgs } from 'node:util';
import { getConfig } from '../src/config/env.js';
import { createVaultContainer } from '../src/container.js';
import { getLogger } from '../src/logger/logger.js';

import { parseVaultNumber } from '../src/mcp/mcp_tools/reference_calculator.js';

const { values } = parseArgs({
  options: {
    user: { type: 'string' },
    session: { type: 'string' },
    values: { type: 'string', default: '10;5' },
    source: { type: 'string', default: 'USER' },
  },
});

const userId = values.user?.trim();
const sessionId = values.session?.trim();
if (!userId || !sessionId) {
  console.error('Usage: npm run vault:seed-test -- --user <id> --session <id> [--values "10;5;1,000"] [--source USER]');
  process.exit(1);
}
if (values.source !== 'USER' && values.source !== 'EXTERNAL') {
  console.error('--source must be USER or EXTERNAL');
  process.exit(1);
}
const numbers = values.values!.split(';').map((v) => v.trim()).filter(Boolean);
// Same rule the calculator applies when it reads them back.
const bad = numbers.filter((v) => parseVaultNumber(v) === null);
if (numbers.length === 0 || bad.length > 0) {
  console.error(`--values must be numbers separated by ';' (bad: ${bad.join(' | ') || 'none given'})`);
  process.exit(1);
}

const container = createVaultContainer(getConfig(), getLogger());
try {
  const results = container.vault.resolveMappings(
    [...new Set(numbers)].map((normalizedValue) => ({
      userId,
      sessionId,
      promptId: 'dev-seed',
      source: values.source as 'USER' | 'EXTERNAL',
      category: 'number' as const,
      normalizedValue,
    })),
  );
  console.log(`Placeholders for user "${userId}", session "${sessionId}", source ${values.source}:`);
  console.table(results.map((r) => ({ placeholder: r.placeholderName, value: r.placeholderValue, reused: r.reused })));
} finally {
  container.close();
}
