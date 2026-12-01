import { randomUUID } from 'node:crypto';

import type { Address } from 'viem';

import type { ExecutionIntent } from '../../domain/execution-intent.js';
import type { SimulationReport } from '../../domain/simulation-report.js';
import {
  AnvilSnapshotIsolation,
  validateRpcChain,
  type AnvilSnapshotClient,
  type ChainIdClient,
} from '../chain-fork.js';
import { buildEoaSimulationReport } from '../report-adapter.js';
import { parseIntentForSimulation } from '../request-adapter.js';
import { runIntentProbe, type IntentCheck } from '../intent-probes.js';
import { SimulatorError } from '../simulator.errors.js';
import type { Simulator } from '../simulator.types.js';
import {
  SimulatorStateReader,
  stateReadClientFromPublicClient,
  type ObservedAccountState,
  type StateReadOptions,
} from '../state-cache.js';
import {
  EoaExecutor,
  eoaExecutionClientFromViem,
  type EoaExecutionResult,
  type EoaExecutorOptions,
  type ViemEoaClients,
} from './eoa-executor.js';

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
  /** Deployed-contract checks (see intent-probes.ts). */
  readonly intentProbe?: (intent: ExecutionIntent) => Promise<readonly IntentCheck[] | undefined>;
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
  readonly intentChecks: readonly IntentCheck[] | undefined;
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
    const intent = parseIntentForSimulation(value);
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
    let extraTokens: readonly Address[] = [];

    const facts = await this.#dependencies.isolation.run(
      async (): Promise<EoaSimulationFacts> => {
        const initial = await this.#dependencies.stateReader.read(intent, {
          stage: 'before_state',
        });
        beforeForRestore = initial;
        const baseFeePerGas = await readBaseFee(this.#dependencies.chainClient, initial.blockNumber);
        const execution = await this.#dependencies.executor.execute(intent);

        // Tokens that moved this account's balance without being named in a step. Their starting balance is
        // read at the pinned block, so they get a correct before/after too.
        extraTokens = discoverUnnamedTokens(intent, execution);
        const before = extraTokens.length === 0
          ? initial
          : await this.#dependencies.stateReader.read(intent, {
            blockNumber: initial.blockNumber,
            stage: 'before_state',
            extraTokens,
          });
        beforeForRestore = before;
        const after = await this.#dependencies.stateReader.read(intent, {
          stage: 'after_state',
          ...(extraTokens.length === 0 ? {} : { extraTokens }),
        });
        const allRan = execution.steps.every((step) => step.status === 'success');
        // Read-only probes, still inside the snapshot.
        const intentChecks = allRan ? await this.#dependencies.intentProbe?.(intent) : undefined;
        return { before, after, execution, baseFeePerGas, intentChecks };
      },
      async () => {
        // A failed initial read cannot mutate chain state; block restoration is sufficient.
        if (!beforeForRestore) return true;
        const restored = await this.#dependencies.stateReader.read(intent, {
          blockNumber: beforeForRestore.blockNumber,
          stage: 'after_state',
          ...(extraTokens.length === 0 ? {} : { extraTokens }),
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
      ...(facts.intentChecks ? { intentChecks: facts.intentChecks } : {}),
    });
  }
}

/** Base fee of the pinned simulation block (0 on chains without one). */
export async function readBaseFee(
  chainClient: EoaSimulationChainClient,
  blockNumber: bigint,
): Promise<bigint> {
  try {
    const block = await chainClient.getBlock({ blockNumber });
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
      intentProbe: (intent) => runIntentProbe(intent, clients.publicClient),
    },
    {
      ...(options.simulationIdFactory === undefined
        ? {}
        : { simulationIdFactory: options.simulationIdFactory }),
      ...(options.now === undefined ? {} : { now: options.now }),
    },
  );
}

/** Tokens in Transfer events that involve the account but that no ERC-20 step names. */
export function discoverUnnamedTokens(
  intent: ExecutionIntent,
  execution: EoaExecutionResult,
): Address[] {
  const account = intent.account.address.toLowerCase();
  const named = new Set(
    intent.steps
      .filter((step) => step.kind === 'erc20_transfer')
      .map((step) => step.to.toLowerCase()),
  );
  const found: Address[] = [];
  for (const step of execution.steps) {
    for (const transfer of step.transfers ?? []) {
      if (!('token' in transfer)) continue;
      const token = transfer.token.toLowerCase() as Address;
      const involvesAccount = transfer.from.toLowerCase() === account || transfer.to.toLowerCase() === account;
      if (involvesAccount && !named.has(token) && !found.includes(token)) found.push(token);
    }
  }
  return found;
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
