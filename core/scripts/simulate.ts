/**
 * Simulate one ExecutionIntent on the managed Anvil fork and print the SimulationReport.
 *
 *   npm run sim -- test/fixtures/simulator/native-transfer.json
 *
 * Requires SIMULATOR_ENABLED=true, SIMULATOR_FORK_URL and SIMULATOR_CHAIN_ID (see docs/simulator.md).
 * stdout: SimulationReport JSON, or { error } with a safe SimulatorError payload. Logs go to stderr.
 */
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { loadConfig } from '../src/config/env.js';
import { createLogger } from '../src/logger/logger.js';
import { createSimulatorContainer } from '../src/simulator/simulator.service.js';
import { SimulatorError } from '../src/simulator/simulator.errors.js';

const { positionals } = parseArgs({ allowPositionals: true, strict: true });

async function main(): Promise<number> {
  const config = loadConfig();
  const logger = createLogger(config.log, { service: 'simulator-cli', fd: 2 });

  const intentPath = positionals[0];
  if (!intentPath) {
    logger.error('usage: npm run sim -- <intent.json>');
    return 2;
  }
  const intent: unknown = JSON.parse(await readFile(intentPath, 'utf8'));

  const container = await createSimulatorContainer(config, logger);
  try {
    // The simulator validates the intent itself and throws INVALID_INTENT on bad input.
    const report = await container.simulator.simulate(intent as never);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } catch (error) {
    if (!(error instanceof SimulatorError)) throw error;
    process.stdout.write(`${JSON.stringify({ error: error.toPayload() }, null, 2)}\n`);
    return 1;
  } finally {
    await container.close();
  }
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    const message = error instanceof SimulatorError
      ? JSON.stringify({ error: error.toPayload() })
      : 'simulation CLI failed';
    process.stderr.write(`${message}\n`);
    process.exit(1);
  },
);
