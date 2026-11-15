import {
  createTestClient,
  createWalletClient,
  http,
} from 'viem';

import type { AppConfig } from '../config/env.js';
import type { Logger } from '../logger/logger.js';
import { AnvilForkProcess } from './anvil-fork.js';
import {
  createEoaSimulatorFromViem,
  type EoaSimulator,
} from './eoa-simulator.js';
import type { ViemEoaClients } from './eoa-executor.js';
import { createSimulatorRpcClient } from './rpc-client.js';
import { SimulatorError } from './simulator.errors.js';

export interface SimulatorRuntimeClientOptions {
  readonly rpcUrl: string;
  readonly timeoutMs: number;
  readonly retryCount: number;
}

export interface SimulatorContainer {
  readonly simulator: EoaSimulator;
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
    const simulator = createEoaSimulatorFromViem(clients, {
      executor: {
        receiptTimeoutMs: simulatorConfig.receiptTimeoutMs,
        receiptPollIntervalMs: simulatorConfig.receiptPollIntervalMs,
      },
    });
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
