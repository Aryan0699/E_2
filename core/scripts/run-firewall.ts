/**
 * Run one prompt through the full input firewall and show what was stored.
 *
 *   npm run firewall:run -- --prompt "Send 5 ETH to alice.eth" --user u1 --session s1
 *   echo "..." | npm run firewall:run -- --user u1 --session s1
 *
 * stdout: JSON { result, storedMappings }. Logs go to stderr.
 */
import { parseArgs } from 'node:util';
import { loadConfig } from '../src/config/env.js';
import { createFirewallContainer } from '../src/container.js';
import { createLogger } from '../src/logger/logger.js';

const { values } = parseArgs({
  options: {
    prompt: { type: 'string', short: 'p' },
    user: { type: 'string', short: 'u' },
    session: { type: 'string', short: 's' },
    source: { type: 'string', default: 'USER' },
    'prompt-id': { type: 'string' },
  },
  strict: true,
});

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function main(): Promise<number> {
  const config = loadConfig();
  const logger = createLogger(config.log, { service: 'firewall-cli', fd: 2 });

  if (!values.user || !values.session) {
    logger.error('--user and --session are required');
    return 2;
  }
  if (values.source !== 'USER' && values.source !== 'EXTERNAL') {
    logger.error('--source must be USER or EXTERNAL');
    return 2;
  }
  const prompt = values.prompt ?? (process.stdin.isTTY ? undefined : await readStdin());
  if (prompt === undefined) {
    logger.error('provide --prompt or pipe the prompt on stdin');
    return 2;
  }

  let container: ReturnType<typeof createFirewallContainer>;
  try {
    container = createFirewallContainer(config, logger);
  } catch (error) {
    logger.error({ err: error }, 'could not open the vault');
    logger.flush();
    return 3;
  }
  try {
    const health = await container.firewall.start();
    logger.info({ health }, 'firewall started');

    const result = await container.firewall.run({
      userId: values.user,
      sessionId: values.session,
      prompt,
      source: values.source,
      ...(values['prompt-id'] ? { promptId: values['prompt-id'] } : {}),
    });

    const storedMappings = container.vault.findMappingsByName(
      { userId: values.user, sessionId: values.session, source: values.source },
      result.placeholders.map((item) => item.placeholder),
    );
    process.stdout.write(JSON.stringify({ result, storedMappings }, null, 2) + '\n');
    return result.blocked ? 1 : 0;
  } catch (error) {
    logger.error({ err: error }, 'firewall run failed');
    return 3;
  } finally {
    await container.close();
    logger.flush();
  }
}

process.exitCode = await main();
