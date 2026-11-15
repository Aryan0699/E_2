import { randomUUID } from 'node:crypto';

import { EoaExecutor, eoaExecutionClientFromViem, type EoaExecutionResult, type EoaExecutorOptions, type ViemEoaClients } from './eoa-executor.js';
import { parseExecutionIntent, type ExecutionIntent } from './execution-intent.js';
import { buildEoaSimulationReport } from './report-builder.js';
import { validateRpcChain, type ChainIdClient } from './rpc-client.js';
import type { SimulationReport } from './simulation-report.js';
import { SimulatorError } from './simulator.errors.js';
import type { Simulator } from './simulator.types.js';
import { AnvilSnapshotIsolation, type AnvilSnapshotClient } from './snapshot-isolation.js';
import {
  SimulatorStateReader,
  stateReadClientFromPublicClient,
  type ObservedAccountState,
  type StateReadOptions,
} from './state-reader.js';

export interface EoaSimulationIsolation {
  run<T>(
    operation: () => Promise<T>,
    verifyRestored?: () => Promise<boolean>,
  ): Promise<T>;
}

export interface EoaSimulationStateReader {
  read(intent: ExecutionIntent, options?: StateReadOptions): Promise<ObservedAccountState>;
}

export interface EoaSimulationExecutor {
  execute(intent: ExecutionIntent): Promise<EoaExecutionResult>;
}

export interface EoaSimulationChainClient extends ChainIdClient {
  getBlock(args: { readonly blockNumber: bigint }): Promise<{
    readonly baseFeePerGas: bigint | null;
  }>;
}

export interface EoaSimulatorDependencies {
  readonly isolation: EoaSimulationIsolation;
  readonly stateReader: EoaSimulationStateReader;
  readonly executor: EoaSimulationExecutor;
  readonly chainClient: EoaSimulationChainClient;
}

export interface EoaSimulatorOptions {
  readonly executor?: EoaExecutorOptions;
  readonly simulationIdFactory?: () => string;
  readonly now?: () => number;
}

interface EoaSimulationFacts {
  readonly before: ObservedAccountState;
  readonly after: ObservedAccountState;
  readonly execution: EoaExecutionResult;
  readonly baseFeePerGas: bigint;
}

/** Complete EOA simulation pipeline. Policy and approval decisions stay outside. */
export class EoaSimulator implements Simulator {
  readonly #dependencies: EoaSimulatorDependencies;
  readonly #simulationIdFactory: () => string;
  readonly #now: () => number;

  constructor(
    dependencies: EoaSimulatorDependencies,
    options: Pick<EoaSimulatorOptions, 'simulationIdFactory' | 'now'> = {},
  ) {
    this.#dependencies = dependencies;
    this.#simulationIdFactory = options.simulationIdFactory ?? (() => `sim-${randomUUID()}`);
    this.#now = options.now ?? (() => performance.now());
  }

  async simulate(value: ExecutionIntent): Promise<SimulationReport> {
    const intent = parseIntent(value);
    if (intent.account.type !== 'eoa') {
      throw new SimulatorError(
        'INVALID_INTENT',
        'validation',
        'The EOA simulator requires an EOA execution account.',
      );
    }

    await validateRpcChain(this.#dependencies.chainClient, intent.chainId);
    const started = this.#now();
    let beforeForRestore: ObservedAccountState | undefined;

    const facts = await this.#dependencies.isolation.run(
      async (): Promise<EoaSimulationFacts> => {
        const before = await this.#dependencies.stateReader.read(intent, {
          stage: 'before_state',
        });
        beforeForRestore = before;
        const baseFeePerGas = await this.#readBaseFee(before.blockNumber);
        const execution = await this.#dependencies.executor.execute(intent);
        const after = await this.#dependencies.stateReader.read(intent, {
          stage: 'after_state',
        });
        return { before, after, execution, baseFeePerGas };
      },
      async () => {
        // A failed initial read cannot mutate chain state; block restoration is sufficient.
        if (!beforeForRestore) return true;
        const restored = await this.#dependencies.stateReader.read(intent, {
          blockNumber: beforeForRestore.blockNumber,
          stage: 'after_state',
        });
        return sameObservedState(beforeForRestore, restored);
      },
    );

    const durationMs = Math.max(0, Math.round(this.#now() - started));
    return buildEoaSimulationReport({
      simulationId: this.#simulationIdFactory(),
      intent,
      baseFeePerGas: facts.baseFeePerGas,
      before: facts.before,
      after: facts.after,
      execution: facts.execution,
      stateRestored: true,
      durationMs,
    });
  }

  async #readBaseFee(blockNumber: bigint): Promise<bigint> {
    try {
      const block = await this.#dependencies.chainClient.getBlock({ blockNumber });
      if (block.baseFeePerGas !== null && block.baseFeePerGas < 0n) {
        throw new Error('negative base fee');
      }
      return block.baseFeePerGas ?? 0n;
    } catch (cause) {
      throw new SimulatorError(
        'STATE_READ_FAILED',
        'before_state',
        'The simulator could not read the simulation block.',
        { cause },
      );
    }
  }
}

export function createEoaSimulatorFromViem(
  clients: ViemEoaClients,
  options: EoaSimulatorOptions = {},
): EoaSimulator {
  const snapshotClient: AnvilSnapshotClient = {
    getBlockNumber: () => clients.publicClient.getBlockNumber(),
    snapshot: () => clients.testClient.snapshot(),
    revert: ({ id }) => clients.testClient.revert({ id }),
  };
  return new EoaSimulator(
    {
      isolation: new AnvilSnapshotIsolation(snapshotClient),
      stateReader: new SimulatorStateReader(
        stateReadClientFromPublicClient(clients.publicClient),
      ),
      executor: new EoaExecutor(
        eoaExecutionClientFromViem(clients),
        options.executor,
      ),
      chainClient: {
        getChainId: () => clients.publicClient.getChainId(),
        getBlock: (args) => clients.publicClient.getBlock(args),
      },
    },
    {
      ...(options.simulationIdFactory === undefined
        ? {}
        : { simulationIdFactory: options.simulationIdFactory }),
      ...(options.now === undefined ? {} : { now: options.now }),
    },
  );
}

export function sameObservedState(
  expected: ObservedAccountState,
  actual: ObservedAccountState,
): boolean {
  if (
    expected.blockNumber !== actual.blockNumber
    || expected.account.toLowerCase() !== actual.account.toLowerCase()
    || expected.nativeBalance !== actual.nativeBalance
    || expected.nonce !== actual.nonce
  ) return false;

  const expectedTokens = new Map(
    expected.tokens.map((token) => [token.token.toLowerCase(), token.balance]),
  );
  const actualTokens = new Map(
    actual.tokens.map((token) => [token.token.toLowerCase(), token.balance]),
  );
  if (expectedTokens.size !== actualTokens.size) return false;
  for (const [token, balance] of expectedTokens) {
    if (!actualTokens.has(token) || actualTokens.get(token) !== balance) return false;
  }

  const expectedCode = new Map(
    expected.code.map((entry) => [entry.address.toLowerCase(), entry.kind]),
  );
  const actualCode = new Map(
    actual.code.map((entry) => [entry.address.toLowerCase(), entry.kind]),
  );
  if (expectedCode.size !== actualCode.size) return false;
  for (const [address, kind] of expectedCode) {
    if (!actualCode.has(address) || actualCode.get(address) !== kind) return false;
  }
  return true;
}

function parseIntent(value: unknown): ExecutionIntent {
  try {
    return parseExecutionIntent(value);
  } catch (cause) {
    throw new SimulatorError(
      'INVALID_INTENT',
      'validation',
      'The simulator received an invalid execution intent.',
      { cause },
    );
  }
}
