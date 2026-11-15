import { createPublicClient, http, type PublicClient } from 'viem';

import { SimulatorError } from './simulator.errors.js';

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_COUNT = 2;

export interface SimulatorRpcClientOptions {
  readonly rpcUrl: string;
  readonly timeoutMs?: number;
  readonly retryCount?: number;
}

/** Minimal dependency used by chain validation and easy to replace in tests. */
export interface ChainIdClient {
  getChainId(): Promise<number>;
}

function validateRpcUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch (cause) {
    throw new SimulatorError(
      'RPC_CONFIGURATION_INVALID',
      'rpc',
      'The simulator RPC URL is invalid.',
      { cause },
    );
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SimulatorError(
      'RPC_CONFIGURATION_INVALID',
      'rpc',
      'The simulator RPC URL must use HTTP or HTTPS.',
    );
  }
  return url.toString();
}

export function createSimulatorRpcClient(
  options: SimulatorRpcClientOptions,
): PublicClient {
  const rpcUrl = validateRpcUrl(options.rpcUrl);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const retryCount = options.retryCount ?? DEFAULT_RETRY_COUNT;

  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new SimulatorError(
      'RPC_CONFIGURATION_INVALID',
      'rpc',
      'The simulator RPC timeout must be a positive integer.',
    );
  }
  if (!Number.isSafeInteger(retryCount) || retryCount < 0) {
    throw new SimulatorError(
      'RPC_CONFIGURATION_INVALID',
      'rpc',
      'The simulator RPC retry count must be a non-negative integer.',
    );
  }

  return createPublicClient({
    // Snapshot/revert moves the chain backwards; cached block data is unsafe.
    cacheTime: 0,
    transport: http(rpcUrl, { timeout: timeoutMs, retryCount }),
  });
}

export async function validateRpcChain(
  client: ChainIdClient,
  expectedChainId: number,
): Promise<number> {
  if (!Number.isSafeInteger(expectedChainId) || expectedChainId <= 0) {
    throw new SimulatorError(
      'INVALID_INTENT',
      'validation',
      'The execution intent has an invalid chain ID.',
    );
  }

  let actualChainId: number;
  try {
    actualChainId = await client.getChainId();
  } catch (cause) {
    throw new SimulatorError(
      'RPC_UNAVAILABLE',
      'rpc',
      'The simulator could not reach the configured chain RPC.',
      { cause },
    );
  }

  if (actualChainId !== expectedChainId) {
    throw new SimulatorError(
      'CHAIN_MISMATCH',
      'rpc',
      `The RPC is connected to chain ${actualChainId}, but the execution intent requires chain ${expectedChainId}.`,
    );
  }
  return actualChainId;
}
