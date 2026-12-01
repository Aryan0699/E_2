import {
  createTestClient,
  createWalletClient,
  http,
} from 'viem';

import type { AppConfig } from '../config/env.js';
import type { ExecutionIntent } from '../domain/execution-intent.js';
import type { SimulationReport } from '../domain/simulation-report.js';
import type { Logger } from '../logger/logger.js';
import { AnvilForkProcess, createSimulatorRpcClient, findFreeLocalPort } from './chain-fork.js';
import {
  EoaExecutor,
  eoaExecutionClientFromViem,
  type ViemEoaClients,
} from './eoa/eoa-executor.js';
import { EoaSimulationSession } from './eoa/eoa-session.js';
import { createEoaSimulatorFromViem } from './eoa/eoa-simulator.js';
import { runIntentProbe } from './intent-probes.js';
import { parseIntentForSimulation } from './request-adapter.js';
import {
  ForkSessionPool,
  type SessionForkRuntime,
  type SessionPoolStatus,
} from './session-pool.js';
import { SimulatorError } from './simulator.errors.js';
import type { SessionSimulator, Simulator } from './simulator.types.js';
import { SimulatorStateReader, stateReadClientFromPublicClient } from './state-cache.js';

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

/** Health of the managed fork, safe to expose (no URLs or chain data). */
export interface SimulatorStatus {
  readonly state: 'idle' | 'starting' | 'ready' | 'failed' | 'closed';
  /** Restarts within the current restart window. */
  readonly recentRestarts: number;
  readonly pid: number | undefined;
}

export interface SimulatorContainer {
  /** One-shot simulation on the shared, supervised fork. */
  readonly simulator: Simulator;
  /** Step-by-step simulation; every session gets its own fork on its own port. */
  readonly sessions: SessionSimulator;
  /** Local loopback URL of the shared fork only; the upstream fork URL is never exposed. */
  readonly rpcUrl: string;
  status(): SimulatorStatus;
  sessionStatus(): SessionPoolStatus;
  close(): Promise<void>;
}

/** One running fork and the simulator wired to it. */
export interface SimulatorRuntime {
  readonly simulator: Simulator;
  readonly rpcUrl: string;
  readonly pid: number | undefined;
  /** False once the fork process has exited. */
  isHealthy(): boolean;
  close(): Promise<void>;
}

export type SimulatorSupervisorEvent =
  | { readonly type: 'started'; readonly pid: number | undefined; readonly restart: boolean }
  | { readonly type: 'start_failed'; readonly code: string }
  | { readonly type: 'discarded'; readonly reason: 'timeout' | 'restore_failed' | 'unhealthy' }
  | { readonly type: 'restart_limit_reached' };

export interface SupervisedSimulatorOptions {
  readonly timeoutMs: number;
  readonly maxRestarts: number;
  readonly restartWindowMs: number;
  readonly restartBackoffMs: number;
  readonly now?: () => number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
  readonly onEvent?: (event: SimulatorSupervisorEvent) => void;
}

const MAX_RESTART_BACKOFF_MS = 30_000;

/**
 * Owns the fork lifecycle around the simulator.
 *
 * - Every simulation has an overall timeout (queue wait + run). On timeout the whole fork is discarded rather than
 *   cancelled mid-run: killing Anvil guarantees the abandoned run cannot keep mutating state, and the next call gets
 *   a fresh fork. Other simulations queued on the discarded fork fail (fail closed) and may be retried.
 * - A crashed fork or a failed snapshot restore is replaced on the next call.
 * - Restarts back off exponentially; after maxRestarts within restartWindowMs it fails fast with FORK_START_FAILED.
 */
export class SupervisedSimulator implements Simulator {
  readonly #startRuntime: () => Promise<SimulatorRuntime>;
  readonly #options: SupervisedSimulatorOptions;
  readonly #now: () => number;
  readonly #sleep: (milliseconds: number) => Promise<void>;
  #runtime: SimulatorRuntime | undefined;
  #starting: Promise<SimulatorRuntime> | undefined;
  #closing: Promise<void> = Promise.resolve();
  #attempted = false;
  #restarts: number[] = [];
  #lastStartFailed = false;
  #closed = false;

  constructor(startRuntime: () => Promise<SimulatorRuntime>, options: SupervisedSimulatorOptions) {
    this.#startRuntime = startRuntime;
    this.#options = options;
    this.#now = options.now ?? (() => Date.now());
    this.#sleep = options.sleep ?? ((milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)));
  }

  /** Starts the first fork eagerly so configuration problems surface at startup. */
  async start(): Promise<SimulatorRuntime> {
    return this.#acquire();
  }

  get rpcUrl(): string | undefined {
    return this.#runtime?.rpcUrl;
  }

  status(): SimulatorStatus {
    const state = this.#closed
      ? 'closed'
      : this.#starting
        ? 'starting'
        : this.#runtime?.isHealthy()
          ? 'ready'
          : this.#lastStartFailed ? 'failed' : 'idle';
    return {
      state,
      recentRestarts: this.#recentRestarts().length,
      pid: this.#runtime?.pid,
    };
  }

  async simulate(value: ExecutionIntent): Promise<SimulationReport> {
    if (this.#closed) {
      throw new SimulatorError('SIMULATION_ABORTED', 'fork', 'The transaction simulator has been shut down.');
    }
    // Reject malformed input before touching (or restarting) the fork.
    const intent = parseIntentForSimulation(value);
    const runtime = await this.#acquire();
    try {
      return await this.#withTimeout(runtime, runtime.simulator.simulate(intent));
    } catch (error) {
      if (error instanceof SimulatorError && error.code === 'RESTORE_FAILED') {
        this.#discard(runtime, 'restore_failed');
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#starting?.catch(() => undefined);
    if (this.#runtime) this.#discard(this.#runtime, undefined);
    await this.#closing;
  }

  #acquire(): Promise<SimulatorRuntime> {
    const current = this.#runtime;
    if (current?.isHealthy()) return Promise.resolve(current);
    if (this.#starting) return this.#starting;
    if (current) this.#discard(current, 'unhealthy');
    const starting = this.#startNew().finally(() => {
      if (this.#starting === starting) this.#starting = undefined;
    });
    this.#starting = starting;
    return starting;
  }

  async #startNew(): Promise<SimulatorRuntime> {
    const restart = this.#attempted;
    this.#attempted = true;
    if (restart) {
      const recent = this.#recentRestarts();
      if (recent.length >= this.#options.maxRestarts) {
        this.#lastStartFailed = true;
        this.#options.onEvent?.({ type: 'restart_limit_reached' });
        throw new SimulatorError(
          'FORK_START_FAILED',
          'fork',
          'The simulator fork keeps failing; restarts are paused for now.',
          { retryable: true },
        );
      }
      this.#restarts = [...recent, this.#now()];
      const delay = Math.min(this.#options.restartBackoffMs * 2 ** recent.length, MAX_RESTART_BACKOFF_MS);
      if (delay > 0) await this.#sleep(delay);
    }

    // The previous fork must have released its port before a new one binds it.
    await this.#closing;
    if (this.#closed) {
      throw new SimulatorError('SIMULATION_ABORTED', 'fork', 'The transaction simulator has been shut down.');
    }
    try {
      const runtime = await this.#startRuntime();
      if (this.#closed) {
        await runtime.close().catch(() => undefined);
        throw new SimulatorError('SIMULATION_ABORTED', 'fork', 'The transaction simulator has been shut down.');
      }
      this.#runtime = runtime;
      this.#lastStartFailed = false;
      this.#options.onEvent?.({ type: 'started', pid: runtime.pid, restart });
      return runtime;
    } catch (cause) {
      this.#lastStartFailed = true;
      const error = cause instanceof SimulatorError
        ? cause
        : new SimulatorError('FORK_START_FAILED', 'fork', 'The simulator fork could not be started.', { cause });
      this.#options.onEvent?.({ type: 'start_failed', code: error.code });
      throw error;
    }
  }

  #discard(runtime: SimulatorRuntime, reason: 'timeout' | 'restore_failed' | 'unhealthy' | undefined): void {
    if (this.#runtime !== runtime) return;
    this.#runtime = undefined;
    if (reason) this.#options.onEvent?.({ type: 'discarded', reason });
    const previous = this.#closing;
    this.#closing = previous.then(() => runtime.close()).catch(() => undefined);
  }

  #recentRestarts(): number[] {
    const cutoff = this.#now() - this.#options.restartWindowMs;
    return this.#restarts.filter((time) => time > cutoff);
  }

  #withTimeout<T>(runtime: SimulatorRuntime, operation: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#discard(runtime, 'timeout');
        reject(new SimulatorError(
          'SIMULATION_TIMEOUT',
          'execution',
          'The simulation did not finish in time.',
        ));
      }, this.#options.timeoutMs);
      operation.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          reject(error);
        },
      );
    });
  }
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

type SimulatorConfig = AppConfig['simulator'];

/** Starts one managed Anvil fork and wires the EOA simulator to it. */
export async function startSimulatorRuntime(
  simulatorConfig: SimulatorConfig & { readonly forkUrl: string; readonly chainId: number },
): Promise<SimulatorRuntime> {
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
    return {
      simulator: new SimulatorService({ eoa }),
      rpcUrl: info.rpcUrl,
      pid: info.pid,
      isHealthy: () => fork.state === 'ready',
      close: () => fork.stop(),
    };
  } catch (error) {
    await fork.stop();
    throw error;
  }
}

const SESSION_FORK_START_ATTEMPTS = 2;

/**
 * Starts one private fork for one session, on a port the OS picks. The fork follows SIMULATOR_FORK_BLOCK, so with
 * the default `latest` every session starts from the newest block.
 */
export async function startSessionRuntime(
  simulatorConfig: SimulatorConfig & { readonly forkUrl: string; readonly chainId: number },
): Promise<SessionForkRuntime> {
  let fork: AnvilForkProcess | undefined;
  let port = 0;
  let info: Awaited<ReturnType<AnvilForkProcess['start']>> | undefined;
  for (let attempt = 1; info === undefined; attempt += 1) {
    port = await findFreeLocalPort(simulatorConfig.host);
    fork = new AnvilForkProcess({
      anvilBin: simulatorConfig.anvilBin,
      forkUrl: simulatorConfig.forkUrl,
      chainId: simulatorConfig.chainId,
      host: simulatorConfig.host,
      port,
      ...(simulatorConfig.forkBlockNumber === undefined
        ? {}
        : { forkBlockNumber: simulatorConfig.forkBlockNumber }),
      startupTimeoutMs: simulatorConfig.startupTimeoutMs,
      shutdownTimeoutMs: simulatorConfig.shutdownTimeoutMs,
      pollIntervalMs: simulatorConfig.pollIntervalMs,
    });
    try {
      info = await fork.start();
    } catch (error) {
      // The OS-picked port may have been taken before Anvil bound it; try once more on a new port.
      if (attempt >= SESSION_FORK_START_ATTEMPTS) throw error;
    }
  }
  const started = fork!;

  try {
    const clients = createSimulatorViemClients({
      rpcUrl: info.rpcUrl,
      timeoutMs: simulatorConfig.rpcTimeoutMs,
      retryCount: simulatorConfig.rpcRetryCount,
    });
    const dependencies = {
      checkpoint: {
        snapshot: () => clients.testClient.snapshot(),
        revert: async (id: `0x${string}`) => {
          const reverted: unknown = await clients.testClient.request({ method: 'evm_revert', params: [id] });
          if (reverted !== true) {
            throw new SimulatorError('REPORT_INVALID', 'report', 'Could not restore the failed step checkpoint.');
          }
        },
      },
      stateReader: new SimulatorStateReader(stateReadClientFromPublicClient(clients.publicClient)),
      executor: new EoaExecutor(eoaExecutionClientFromViem(clients), {
        receiptTimeoutMs: simulatorConfig.receiptTimeoutMs,
        receiptPollIntervalMs: simulatorConfig.receiptPollIntervalMs,
      }),
      chainClient: {
        getChainId: () => clients.publicClient.getChainId(),
        getBlock: (args: { readonly blockNumber: bigint }) => clients.publicClient.getBlock(args),
      },
      intentProbe: (intent: ExecutionIntent) => runIntentProbe(intent, clients.publicClient),
    };
    return {
      pid: info.pid,
      port,
      openSession: (intent) => EoaSimulationSession.open(intent, dependencies),
      close: () => started.stop(),
    };
  } catch (error) {
    await started.stop();
    throw error;
  }
}

/** Starts the supervised fork and returns the production simulator. */
export async function createSimulatorContainer(
  config: AppConfig,
  logger: Logger,
): Promise<SimulatorContainer> {
  const simulatorConfig = config.simulator;
  const { forkUrl, chainId } = simulatorConfig;
  if (!simulatorConfig.enabled || forkUrl === undefined || chainId === undefined) {
    throw new SimulatorError(
      'FORK_CONFIGURATION_INVALID',
      'fork',
      'The transaction simulator is not enabled or fully configured.',
    );
  }

  const log = logger.child({ module: 'simulator.runtime' });
  const supervisor = new SupervisedSimulator(
    () => startSimulatorRuntime({ ...simulatorConfig, forkUrl, chainId }),
    {
      timeoutMs: simulatorConfig.timeoutMs,
      maxRestarts: simulatorConfig.maxRestarts,
      restartWindowMs: simulatorConfig.restartWindowMs,
      restartBackoffMs: simulatorConfig.restartBackoffMs,
      // Events carry only codes and the local pid: never URLs, intents or chain data.
      onEvent: (event) => {
        if (event.type === 'started') log.info({ event: event.type, pid: event.pid, restart: event.restart }, 'transaction simulator ready');
        else log.warn({ event: event.type, ...('reason' in event ? { reason: event.reason } : {}), ...('code' in event ? { code: event.code } : {}) }, 'transaction simulator fork event');
      },
    },
  );

  const sessions = new ForkSessionPool(
    () => startSessionRuntime({ ...simulatorConfig, forkUrl, chainId }),
    {
      maxSessions: simulatorConfig.maxSessions,
      acquireTimeoutMs: simulatorConfig.sessionWaitMs,
      stepTimeoutMs: simulatorConfig.timeoutMs,
      sessionTimeoutMs: simulatorConfig.sessionTimeoutMs,
      maxStartFailures: Math.max(1, simulatorConfig.maxRestarts),
      startFailureWindowMs: simulatorConfig.restartWindowMs,
      // Codes and local pids only, never URLs, intents or chain data.
      onEvent: (event) => {
        if (event.type === 'session_opened' || event.type === 'session_closed') {
          log.debug({ event: event.type, ...('pid' in event ? { pid: event.pid, port: event.port } : {}), ...('reason' in event ? { reason: event.reason } : {}) }, 'simulation session event');
        } else {
          log.warn({ event: event.type, ...('code' in event ? { code: event.code } : {}) }, 'simulation session event');
        }
      },
    },
  );

  // Session forks are child processes; kill them if the host exits without closing the container.
  const killSessionForks = () => {
    for (const pid of sessions.pids()) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  };
  process.once('exit', killSessionForks);

  let first: SimulatorRuntime;
  try {
    first = await supervisor.start();
  } catch (error) {
    process.removeListener('exit', killSessionForks);
    await sessions.close();
    throw error;
  }
  return {
    simulator: supervisor,
    sessions,
    rpcUrl: first.rpcUrl,
    status: () => supervisor.status(),
    sessionStatus: () => sessions.status(),
    async close() {
      await Promise.all([supervisor.close(), sessions.close()]);
      process.removeListener('exit', killSessionForks);
      log.info('transaction simulator stopped');
    },
  };
}
