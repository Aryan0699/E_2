/**
 * Simulate one ExecutionIntent and print the result.
 *
 *   npm run sim -- test/fixtures/simulator/native-transfer.json            one-shot on the shared fork
 *   npm run sim -- --steps test/fixtures/simulator/native-transfer.json    step by step on a private fork
 *
 * Requires SIMULATOR_ENABLED=true, SIMULATOR_FORK_URL and SIMULATOR_CHAIN_ID (see docs/simulator.md).
 *
 * stdout, one-shot: the SimulationReport JSON, or { error } with a safe SimulatorError payload.
 * stdout, --steps:  { fork: { port, pid }, steps: [{ step, report }, ...], stoppedAtStep, error? }.
 *                   reports[N-1] covers steps 1..N; it stops after the first failed step, like the orchestrator.
 * Logs go to stderr.
 */
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';

import { loadConfig, type AppConfig } from '../src/config/env.js';
import type { SimulationReport } from '../src/domain/simulation-report.js';
import { createLogger, type Logger } from '../src/logger/logger.js';
import { ForkSessionPool } from '../src/simulator/session-pool.js';
import { createSimulatorContainer, startSessionRuntime } from '../src/simulator/simulator.service.js';
import { SimulatorError } from '../src/simulator/simulator.errors.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  strict: true,
  options: { steps: { type: 'boolean', default: false } },
});

function print(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function oneShot(config: AppConfig, logger: Logger, intent: unknown): Promise<number> {
  const container = await createSimulatorContainer(config, logger);
  try {
    // The simulator validates the intent itself and throws INVALID_INTENT on bad input.
    print(await container.simulator.simulate(intent as never));
    return 0;
  } catch (error) {
    if (!(error instanceof SimulatorError)) throw error;
    print({ error: error.toPayload() });
    return 1;
  } finally {
    await container.close();
  }
}

async function stepByStep(config: AppConfig, logger: Logger, intent: unknown): Promise<number> {
  const simulatorConfig = config.simulator;
  const { forkUrl, chainId } = simulatorConfig;
  if (!simulatorConfig.enabled || forkUrl === undefined || chainId === undefined) {
    throw new SimulatorError(
      'FORK_CONFIGURATION_INVALID',
      'fork',
      'The transaction simulator is not enabled or fully configured.',
    );
  }

  let fork: { port: number; pid: number | undefined } | undefined;
  const pool = new ForkSessionPool(
    () => startSessionRuntime({ ...simulatorConfig, forkUrl, chainId }),
    {
      maxSessions: 1,
      acquireTimeoutMs: simulatorConfig.sessionWaitMs,
      stepTimeoutMs: simulatorConfig.timeoutMs,
      sessionTimeoutMs: simulatorConfig.sessionTimeoutMs,
      maxStartFailures: Math.max(1, simulatorConfig.maxRestarts),
      startFailureWindowMs: simulatorConfig.restartWindowMs,
      onEvent: (event) => {
        if (event.type === 'session_opened') {
          fork = { port: event.port, pid: event.pid };
          logger.info(fork, 'session fork started');
        }
      },
    },
  );

  const steps: { step: number; report: SimulationReport }[] = [];
  const output = () => ({ fork: fork ?? null, steps, stoppedAtStep: steps.length });
  try {
    const session = await pool.openSession(intent as never);
    try {
      for (let step = 1; step <= session.stepCount; step += 1) {
        const report = await session.runStep(step);
        steps.push({ step, report });
        logger.info({ step, allSucceeded: report.outcome.allSucceeded }, 'step simulated');
        if (!report.outcome.allSucceeded) break;
      }
    } finally {
      await session.close();
    }
    print(output());
    return 0;
  } catch (error) {
    if (!(error instanceof SimulatorError)) throw error;
    print({ ...output(), error: error.toPayload() });
    return 1;
  } finally {
    await pool.close();
  }
}

async function main(): Promise<number> {
  const config = loadConfig();
  const logger = createLogger(config.log, { service: 'simulator-cli', fd: 2 });

  const intentPath = positionals[0];
  if (!intentPath) {
    logger.error('usage: npm run sim -- [--steps] <intent.json>');
    return 2;
  }
  const intent: unknown = JSON.parse(await readFile(intentPath, 'utf8'));
  return values.steps ? stepByStep(config, logger, intent) : oneShot(config, logger, intent);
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
