import {
  createTestClient,
  createWalletClient,
  http,
} from 'viem';

import type { AppConfig } from '../config/env.js';
import type { ExecutionIntent } from '../domain/execution-intent.js';
import type { SimulationReport } from '../domain/simulation-report.js';
import type { Logger } from '../logger/logger.js';
import { AnvilForkProcess, createSimulatorRpcClient } from './chain-fork.js';
import type { ViemEoaClients } from './eoa/eoa-executor.js';
import { createEoaSimulatorFromViem } from './eoa/eoa-simulator.js';
import { parseIntentForSimulation } from './request-adapter.js';
import { SimulatorError } from './simulator.errors.js';
import type { Simulator } from './simulator.types.js';

/** Per-account-type simulators. Smart-account simulators are added in later phases. */
export interface AccountSimulators {
  readonly eoa: Simulator;
}

/**
 * The simulator entry point: validates the intent once and dispatches on the account type.
 * Callers depend only on the Simulator interface.
 */
export class SimulatorService implements Simulator {
  readonly #simulators: AccountSimulators;

  constructor(simulators: AccountSimulators) {
    this.#simulators = simulators;
  }

  async simulate(value: ExecutionIntent): Promise<SimulationReport> {
    const intent = parseIntentForSimulation(value);
    if (intent.account.type === 'eoa') return this.#simulators.eoa.simulate(intent);
    throw new SimulatorError(
      'INVALID_INTENT',
      'validation',
      'Smart-account simulation is not available yet.',
    );
  }
}

export interface SimulatorRuntimeClientOptions {
  readonly rpcUrl: string;
  readonly timeoutMs: number;
  readonly retryCount: number;
}

export interface SimulatorContainer {
  readonly simulator: Simulator;
  /** Local loopback URL only; the upstream fork URL is never exposed. */
  readonly rpcUrl: string;
  close(): Promise<void>;
}

export function createSimulatorViemClients(
  options: SimulatorRuntimeClientOptions,
): ViemEoaClients {
  const transportOptions = {
    timeout: options.timeoutMs,
    retryCount: options.retryCount,
  };
  return {
    publicClient: createSimulatorRpcClient(options),
    testClient: createTestClient({
      mode: 'anvil',
      cacheTime: 0,
      transport: http(options.rpcUrl, transportOptions),
    }),
    walletClient: createWalletClient({
      cacheTime: 0,
      transport: http(options.rpcUrl, transportOptions),
    }),
  };
}

/** Starts the managed fork and wires the production EOA simulator. */
export async function createSimulatorContainer(
  config: AppConfig,
  logger: Logger,
): Promise<SimulatorContainer> {
  const simulatorConfig = config.simulator;
  if (
    !simulatorConfig.enabled
    || simulatorConfig.forkUrl === undefined
    || simulatorConfig.chainId === undefined
  ) {
    throw new SimulatorError(
      'FORK_CONFIGURATION_INVALID',
      'fork',
      'The transaction simulator is not enabled or fully configured.',
    );
  }

  const log = logger.child({ module: 'simulator.runtime' });
  const fork = new AnvilForkProcess({
    anvilBin: simulatorConfig.anvilBin,
    forkUrl: simulatorConfig.forkUrl,
    chainId: simulatorConfig.chainId,
    host: simulatorConfig.host,
    port: simulatorConfig.port,
    ...(simulatorConfig.forkBlockNumber === undefined
      ? {}
      : { forkBlockNumber: simulatorConfig.forkBlockNumber }),
    startupTimeoutMs: simulatorConfig.startupTimeoutMs,
    shutdownTimeoutMs: simulatorConfig.shutdownTimeoutMs,
    pollIntervalMs: simulatorConfig.pollIntervalMs,
  });

  const info = await fork.start();
  try {
    const clients = createSimulatorViemClients({
      rpcUrl: info.rpcUrl,
      timeoutMs: simulatorConfig.rpcTimeoutMs,
      retryCount: simulatorConfig.rpcRetryCount,
    });
    const eoa = createEoaSimulatorFromViem(clients, {
      executor: {
        receiptTimeoutMs: simulatorConfig.receiptTimeoutMs,
        receiptPollIntervalMs: simulatorConfig.receiptPollIntervalMs,
      },
    });
    const simulator = new SimulatorService({ eoa });
    log.info(
      { pid: info.pid, chainId: info.chainId, rpcUrl: info.rpcUrl },
      'transaction simulator ready',
    );
    let closed = false;
    return {
      simulator,
      rpcUrl: info.rpcUrl,
      async close() {
        if (closed) return;
        closed = true;
        await fork.stop();
        log.info({ pid: info.pid }, 'transaction simulator stopped');
      },
    };
  } catch (error) {
    await fork.stop();
    throw error;
  }
}
