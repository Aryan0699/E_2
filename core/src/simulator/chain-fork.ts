import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';

import { createPublicClient, http, type PublicClient } from 'viem';

import { SimulatorError } from './simulator.errors.js';

/*
 * Chain fork: RPC client and chain-ID validation, snapshot/revert isolation, and the managed Anvil process.
 */

// --- RPC client and chain validation ----------------------------------------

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

// --- Snapshot isolation -----------------------------------------------------

export type AnvilSnapshotId = `0x${string}`;

export interface AnvilSnapshotClient {
  snapshot(): Promise<unknown>;
  revert(args: { readonly id: AnvilSnapshotId }): Promise<boolean | void>;
  getBlockNumber(): Promise<bigint>;
}

/**
 * Serializes work on one Anvil instance and guarantees that each operation is
 * reverted to its starting block before the next operation can begin.
 */
export class AnvilSnapshotIsolation {
  readonly #client: AnvilSnapshotClient;
  #queue: Promise<void> = Promise.resolve();
  #usable = true;

  constructor(client: AnvilSnapshotClient) {
    this.#client = client;
  }

  get usable(): boolean {
    return this.#usable;
  }

  run<T>(
    operation: () => Promise<T>,
    verifyRestored?: () => Promise<boolean>,
  ): Promise<T> {
    const run = this.#queue.then(() => this.#runNow(operation, verifyRestored));
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async #runNow<T>(
    operation: () => Promise<T>,
    verifyRestored?: () => Promise<boolean>,
  ): Promise<T> {
    if (!this.#usable) {
      throw new SimulatorError(
        'RESTORE_FAILED',
        'restore',
        'The Anvil fork is unusable because a previous restoration failed.',
      );
    }

    let startingBlock: bigint;
    let snapshotId: AnvilSnapshotId;
    try {
      startingBlock = await this.#client.getBlockNumber();
      snapshotId = parseSnapshotId(await this.#client.snapshot());
    } catch (cause) {
      if (cause instanceof SimulatorError && cause.code === 'SNAPSHOT_FAILED') throw cause;
      throw new SimulatorError(
        'SNAPSHOT_FAILED',
        'snapshot',
        'The simulator could not create an Anvil state snapshot.',
        { cause },
      );
    }

    let result: T | undefined;
    let operationFailed = false;
    let operationError: unknown;
    try {
      result = await operation();
    } catch (error) {
      operationFailed = true;
      operationError = error;
    }

    try {
      const reverted = await this.#client.revert({ id: snapshotId });
      if (reverted === false) throw new Error('Anvil rejected the snapshot ID.');
      const restoredBlock = await this.#client.getBlockNumber();
      if (restoredBlock !== startingBlock) {
        throw new Error('Anvil returned a different block after restoration.');
      }
      if (verifyRestored && !(await verifyRestored())) {
        throw new Error('The restored chain state does not match the pre-simulation state.');
      }
    } catch (restoreError) {
      this.#usable = false;
      throw new SimulatorError(
        'RESTORE_FAILED',
        'restore',
        'The simulator could not restore the Anvil fork state.',
        {
          cause: operationFailed
            ? new AggregateError([operationError, restoreError], 'Operation and restoration both failed.')
            : restoreError,
        },
      );
    }

    if (operationFailed) throw operationError;
    return result as T;
  }
}

export function parseSnapshotId(value: unknown): AnvilSnapshotId {
  if (typeof value !== 'string' || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/.test(value)) {
    throw new SimulatorError(
      'SNAPSHOT_FAILED',
      'snapshot',
      'Anvil returned an invalid snapshot identifier.',
    );
  }
  return value as AnvilSnapshotId;
}

// --- Managed Anvil fork process ---------------------------------------------

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 8545;
const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const DEFAULT_POLL_INTERVAL_MS = 100;

export type AnvilForkState =
  | 'idle'
  | 'starting'
  | 'ready'
  | 'stopping'
  | 'stopped'
  | 'crashed';

export interface AnvilForkOptions {
  readonly anvilBin: string;
  readonly forkUrl: string;
  readonly chainId: number;
  readonly host?: '127.0.0.1' | 'localhost';
  readonly port?: number;
  readonly forkBlockNumber?: bigint;
  readonly startupTimeoutMs?: number;
  readonly shutdownTimeoutMs?: number;
  readonly pollIntervalMs?: number;
}

export interface AnvilForkInfo {
  readonly rpcUrl: string;
  readonly chainId: number;
  readonly pid: number | undefined;
}

export type AnvilSpawn = (
  command: string,
  args: readonly string[],
) => ChildProcess;

export type AnvilProbe = (
  rpcUrl: string,
  expectedChainId: number,
) => Promise<void>;

export interface AnvilForkDependencies {
  readonly spawn?: AnvilSpawn;
  readonly probe?: AnvilProbe;
}

interface NormalizedOptions {
  readonly anvilBin: string;
  readonly forkUrl: string;
  readonly chainId: number;
  readonly host: '127.0.0.1' | 'localhost';
  readonly port: number;
  readonly forkBlockNumber: bigint | undefined;
  readonly startupTimeoutMs: number;
  readonly shutdownTimeoutMs: number;
  readonly pollIntervalMs: number;
}

type TerminalEvent =
  | { readonly kind: 'exit'; readonly code: number | null; readonly signal: NodeJS.Signals | null }
  | { readonly kind: 'error'; readonly error: Error };

function invalidConfiguration(message: string, cause?: unknown): never {
  throw new SimulatorError(
    'FORK_CONFIGURATION_INVALID',
    'fork',
    message,
    { cause },
  );
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    invalidConfiguration(`${name} must be a positive integer.`);
  }
  return value;
}

function normalizeOptions(options: AnvilForkOptions): NormalizedOptions {
  if (!options.anvilBin.trim()) invalidConfiguration('The Anvil executable is required.');

  let forkUrl: URL;
  try {
    forkUrl = new URL(options.forkUrl);
  } catch (cause) {
    invalidConfiguration('The Anvil fork URL is invalid.', cause);
  }
  if (forkUrl.protocol !== 'http:' && forkUrl.protocol !== 'https:') {
    invalidConfiguration('The Anvil fork URL must use HTTP or HTTPS.');
  }

  const host = options.host ?? DEFAULT_HOST;
  if (host !== '127.0.0.1' && host !== 'localhost') {
    invalidConfiguration('Anvil must bind to the local loopback interface.');
  }

  if (!Number.isSafeInteger(options.chainId) || options.chainId <= 0) {
    invalidConfiguration('The Anvil chain ID must be a positive integer.');
  }
  if (options.forkBlockNumber !== undefined && options.forkBlockNumber < 0n) {
    invalidConfiguration('The Anvil fork block number must not be negative.');
  }

  const port = positiveInteger(options.port ?? DEFAULT_PORT, 'The Anvil port');
  if (port > 65_535) invalidConfiguration('The Anvil port must not exceed 65535.');

  return {
    anvilBin: options.anvilBin,
    forkUrl: forkUrl.toString(),
    chainId: options.chainId,
    host,
    port,
    forkBlockNumber: options.forkBlockNumber,
    startupTimeoutMs: positiveInteger(
      options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
      'The Anvil startup timeout',
    ),
    shutdownTimeoutMs: positiveInteger(
      options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS,
      'The Anvil shutdown timeout',
    ),
    pollIntervalMs: positiveInteger(
      options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      'The Anvil readiness poll interval',
    ),
  };
}

function defaultSpawn(command: string, args: readonly string[]): ChildProcess {
  return spawn(command, args, {
    //experiment
   stdio: ['ignore', 'ignore', 'pipe'],
    env: process.env,
  });
}

async function defaultProbe(rpcUrl: string, expectedChainId: number): Promise<void> {
  const client = createSimulatorRpcClient({
    rpcUrl,
    retryCount: 0,
    timeoutMs: 1_000,
  });
  await validateRpcChain(client, expectedChainId);
  await client.getBlockNumber();
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Asks the OS for a free loopback port. Another process could take it before Anvil binds it; Anvil then exits
 * during startup and the caller retries with a new port.
 */
export function findFreeLocalPort(host: '127.0.0.1' | 'localhost' = DEFAULT_HOST): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, host, () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : undefined;
      server.close(() => {
        if (port === undefined) reject(new Error('no port assigned'));
        else resolve(port);
      });
    });
  });
}

/** Owns one local Anvil fork from startup through guaranteed process cleanup. */
export class AnvilForkProcess {
  readonly #options: NormalizedOptions;
  readonly #spawn: AnvilSpawn;
  readonly #probe: AnvilProbe;
  #state: AnvilForkState = 'idle';
  #child: ChildProcess | null = null;
  #terminal: Promise<TerminalEvent> | null = null;

  constructor(options: AnvilForkOptions, dependencies: AnvilForkDependencies = {}) {
    this.#options = normalizeOptions(options);
    this.#spawn = dependencies.spawn ?? defaultSpawn;
    this.#probe = dependencies.probe ?? defaultProbe;
  }

  get state(): AnvilForkState {
    return this.#state;
  }

  get rpcUrl(): string {
    return `http://${this.#options.host}:${this.#options.port}`;
  }

  async start(): Promise<AnvilForkInfo> {
    if (this.#state === 'ready' && this.#child) return this.#info(this.#child);
    if (this.#state === 'starting' || this.#state === 'stopping') {
      throw new SimulatorError(
        'FORK_START_FAILED',
        'fork',
        `Cannot start the Anvil fork while it is ${this.#state}.`,
      );
    }

    this.#state = 'starting';
    let child: ChildProcess;
    try {
      child = this.#spawn(this.#options.anvilBin, this.#arguments());
    } catch (cause) {
      this.#state = 'crashed';
      throw this.#startupError('The Anvil fork process could not be started.', cause);
    }
    this.#child = child;
    // Capture Anvil's stderr for debugging.
child.stderr?.on('data', (chunk: Buffer) => {
  console.error('[anvil] stderr:', chunk.toString().trim());
});
    this.#terminal = new Promise((resolve) => {
      child.once('exit', (code, signal) => {
          console.error('[anvil] Process exited', {
    pid: child.pid,
    code,
    signal,
    state: this.#state,
  });
        resolve({ kind: 'exit', code, signal });});
      child.once('error', (error) => resolve({ kind: 'error', error }));
    });
    void this.#terminal.then(() => {
      if (this.#state === 'ready') this.#state = 'crashed';
    });

    try {
      await this.#waitUntilReady();
      this.#state = 'ready';
      return this.#info(child);
    } catch (error) {
      console.error('[anvil] Starting fork', {
  pid: this.#child?.pid,
  rpcUrl: this.rpcUrl,
  state: this.#state,
});
      await this.#terminate();
      this.#state = 'crashed';
      if (error instanceof SimulatorError) throw error;
      throw this.#startupError('The Anvil fork process could not be started.', error);
    }
  }

  async stop(): Promise<void> {
    if (!this.#child || this.#state === 'stopped') return;
    console.error('[anvil] Stopping fork', {
    pid: this.#child.pid,
    rpcUrl: this.rpcUrl,
    state: this.#state,
  });
    this.#state = 'stopping';
    await this.#terminate();
    this.#state = 'stopped';
  }

  #arguments(): string[] {
    return [
      '--host', this.#options.host,
      '--port', String(this.#options.port),
      '--chain-id', String(this.#options.chainId),
      '--fork-url', this.#options.forkUrl,
      ...(this.#options.forkBlockNumber === undefined
        ? []
        : ['--fork-block-number', String(this.#options.forkBlockNumber)]),
    ];
  }

  #info(child: ChildProcess): AnvilForkInfo {
    return {
      rpcUrl: this.rpcUrl,
      chainId: this.#options.chainId,
      pid: child.pid,
    };
  }

  async #waitUntilReady(): Promise<void> {
    const deadline = Date.now() + this.#options.startupTimeoutMs;
    while (Date.now() < deadline) {
      const remainingMs = Math.max(0, deadline - Date.now());
      const probe = this.#probe(this.rpcUrl, this.#options.chainId).then(
        () => ({ kind: 'ready' }) as const,
        () => ({ kind: 'not-ready' }) as const,
      );
      let timeoutHandle: NodeJS.Timeout | undefined;
      const startupTimeout = new Promise<{ readonly kind: 'timeout' }>((resolve) => {
        timeoutHandle = setTimeout(() => resolve({ kind: 'timeout' }), remainingMs);
      });
      const outcome = await Promise.race([probe, this.#terminal!, startupTimeout]);
      clearTimeout(timeoutHandle);
      if (outcome.kind === 'ready') return;
      if (outcome.kind === 'timeout') break;
      if (outcome.kind === 'exit') {
        throw this.#startupError('The Anvil fork exited before becoming ready.');
      }
      if (outcome.kind === 'error') {
        throw this.#startupError('The Anvil fork process could not be started.', outcome.error);
      }
      await Promise.race([delay(this.#options.pollIntervalMs), this.#terminal!]);
    }
    throw this.#startupError('The Anvil fork did not become ready before the startup timeout.');
  }

  #startupError(message: string, cause?: unknown): SimulatorError {
    return new SimulatorError('FORK_START_FAILED', 'fork', message, { cause });
  }

  async #terminate(): Promise<void> {
    const child = this.#child;
    const terminal = this.#terminal;
    if (!child || !terminal || child.exitCode !== null || child.signalCode !== null) return;

    child.kill('SIGTERM');
    if (await this.#waitForExit(terminal, this.#options.shutdownTimeoutMs)) return;
    child.kill('SIGKILL');
    await this.#waitForExit(terminal, this.#options.shutdownTimeoutMs);
  }

  async #waitForExit(terminal: Promise<TerminalEvent>, timeoutMs: number): Promise<boolean> {
    let timeoutHandle: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((resolve) => {
      timeoutHandle = setTimeout(() => resolve(false), timeoutMs);
    });
    const result = await Promise.race([terminal.then(() => true as const), timeout]);
    clearTimeout(timeoutHandle);
    return result;
  }
}
