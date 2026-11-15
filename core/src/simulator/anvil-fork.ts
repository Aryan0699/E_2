import { spawn, type ChildProcess } from 'node:child_process';

import { createSimulatorRpcClient, validateRpcChain } from './rpc-client.js';
import { SimulatorError } from './simulator.errors.js';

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
    stdio: 'ignore',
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
    this.#terminal = new Promise((resolve) => {
      child.once('exit', (code, signal) => resolve({ kind: 'exit', code, signal }));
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
      await this.#terminate();
      this.#state = 'crashed';
      if (error instanceof SimulatorError) throw error;
      throw this.#startupError('The Anvil fork process could not be started.', error);
    }
  }

  async stop(): Promise<void> {
    if (!this.#child || this.#state === 'stopped') return;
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
