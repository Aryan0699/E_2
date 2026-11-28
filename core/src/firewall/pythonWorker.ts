import { spawn, type ChildProcessByStdio } from 'node:child_process';
import fs from 'node:fs';
import { once } from 'node:events';
import type { Readable, Writable } from 'node:stream';
import type { z } from 'zod';
import type { Logger } from '../logger/logger.js';
import {
  FirewallError,
  FirewallProtocolError,
  FirewallRequestError,
  FirewallStartupError,
  FirewallTimeoutError,
  FirewallWorkerExitedError,
  WorkerRpcError,
} from './errors.js';
import { NdjsonDecoder } from './ndjson.js';
import {
  FatalEventData,
  IncomingMessage,
  ReadyEventData,
  type RequestMessage,
} from './protocol.js';

export interface PythonWorkerOptions {
  readonly pythonBin: string;
  readonly module: string;
  readonly cwd: string;
  /** Complete environment for the child; nothing is inherited implicitly. */
  readonly env: Readonly<Record<string, string>>;
  readonly startupTimeoutMs: number;
  readonly shutdownTimeoutMs: number;
  readonly maxMessageBytes: number;
}

export type WorkerState = 'idle' | 'starting' | 'ready' | 'stopping' | 'stopped' | 'crashed';

/** Core-side handler for a request the worker sends to us (e.g. vault.resolve). */
export type RpcHandler = (params: Record<string, unknown>) => unknown;

interface Pending {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: NodeJS.Timeout;
  readonly onEvent?: (event: { stage: string; status: 'running' | 'success' | 'failed'; summary: Record<string, unknown> }) => void;
}

type Child = ChildProcessByStdio<Writable, Readable, Readable>;

const STDERR_LINE_LIMIT = 64 * 1024;
const PY_LEVELS: Record<string, 'debug' | 'info' | 'warn' | 'error' | 'fatal'> = {
  debug: 'debug',
  info: 'info',
  warning: 'warn',
  error: 'error',
  critical: 'fatal',
};

/**
 * Supervises one Python worker process and speaks NDJSON RPC with it over
 * stdin/stdout. Requests flow in both directions; stderr carries JSON logs.
 */
export class PythonWorker {
  readonly #options: PythonWorkerOptions;
  readonly #logger: Logger;
  readonly #pyLogger: Logger;
  readonly #handlers = new Map<string, RpcHandler>();
  readonly #pending = new Map<string, Pending>();
  #child: Child | null = null;
  #state: WorkerState = 'idle';
  #nextId = 1;
  #ready: ReadyEventData | null = null;
  #fatal: FatalEventData | null = null;
  #onReady: ((ready: ReadyEventData) => void) | null = null;
  #exited: Promise<void> = Promise.resolve();

  constructor(options: PythonWorkerOptions, logger: Logger) {
    this.#options = options;
    this.#logger = logger.child({ module: 'firewall.worker' });
    this.#pyLogger = logger.child({ module: 'firewall.python' });
  }

  get state(): WorkerState {
    return this.#state;
  }

  get readyInfo(): ReadyEventData | null {
    return this.#ready;
  }

  registerHandler(method: string, handler: RpcHandler): void {
    this.#handlers.set(method, handler);
  }

  async start(): Promise<ReadyEventData> {
    if (this.#state === 'ready' && this.#ready) return this.#ready;
    if (this.#state === 'starting' || this.#state === 'stopping') {
      throw new FirewallStartupError('WORKER_BUSY', `Cannot start worker while ${this.#state}`);
    }
    this.#preflight();

    const { pythonBin, module, cwd, env, startupTimeoutMs } = this.#options;
    this.#state = 'starting';
    this.#ready = null;
    this.#fatal = null;
    const started = performance.now();
    this.#logger.info({ pythonBin, module, cwd }, 'spawning python worker');

    let child: Child;
    try {
      child = spawn(pythonBin, ['-m', module], { cwd, env: { ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (cause) {
      this.#state = 'crashed';
      throw new FirewallStartupError('WORKER_SPAWN_FAILED', 'Failed to spawn Python worker', undefined, { cause });
    }
    this.#child = child;
    this.#wire(child);

    try {
      const ready = await this.#waitForReady(child, startupTimeoutMs);
      this.#ready = ready;
      this.#state = 'ready';
      const level = Object.values(ready.components).some((c) => c.status === 'unavailable') ? 'warn' : 'info';
      this.#logger[level](
        { pid: ready.pid, components: ready.components, durationMs: Math.round(performance.now() - started) },
        'python worker ready',
      );
      return ready;
    } catch (error) {
      this.#logger.error({ err: error }, 'python worker failed to start');
      await this.#terminate();
      this.#state = 'crashed';
      throw error;
    }
  }

  /** Send a request to the worker and validate the result with `schema`. */
  call<T>(method: string, params: Record<string, unknown>, schema: z.ZodType<T>, timeoutMs: number,
    onEvent?: Pending['onEvent']): Promise<T> {
    if (this.#state !== 'ready' || !this.#child) {
      return Promise.reject(new FirewallError('WORKER_NOT_READY', `Worker is ${this.#state}`));
    }
    const id = `core-${this.#nextId++}`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        this.#logger.error({ method, id, timeoutMs }, 'worker request timed out; restarting worker');
        reject(new FirewallTimeoutError(method, timeoutMs));
        // A stuck pipeline would block every later request: fail closed and recycle.
        void this.#terminate();
      }, timeoutMs);
      this.#pending.set(id, { method, resolve, reject, timer, ...(onEvent ? { onEvent } : {}) });
      try {
        this.#send({ kind: 'request', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error as Error);
      }
    }).then((result) => {
      const parsed = schema.safeParse(result);
      if (!parsed.success) {
        throw new FirewallProtocolError('INVALID_RESULT', `Invalid ${method} result: ${parsed.error.message}`);
      }
      return parsed.data;
    });
  }

  /** Graceful stop: close stdin (worker exits on EOF), then escalate signals. */
  async stop(): Promise<void> {
    const child = this.#child;
    if (!child || this.#state === 'stopped') return;
    this.#state = 'stopping';
    this.#logger.info({ pid: child.pid }, 'stopping python worker');
    child.stdin.end();
    if (!(await this.#waitExit(this.#options.shutdownTimeoutMs))) {
      this.#logger.warn({ pid: child.pid }, 'worker did not exit after EOF; sending SIGTERM');
      await this.#terminate();
    }
    this.#state = 'stopped';
  }

  // ---------------------------------------------------------------- internals

  #preflight(): void {
    const { pythonBin, cwd } = this.#options;
    try {
      fs.accessSync(pythonBin, fs.constants.X_OK);
    } catch (cause) {
      throw new FirewallStartupError(
        'PYTHON_NOT_FOUND',
        `Python interpreter not found or not executable at ${pythonBin}. ` +
          'Create the input_firewall virtualenv (see input_firewall/README.md).',
        'python',
        { cause },
      );
    }
    if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
      throw new FirewallStartupError('FIREWALL_PROJECT_NOT_FOUND', `Firewall project directory missing: ${cwd}`, 'python');
    }
  }

  #wire(child: Child): void {
    const stdout = new NdjsonDecoder(this.#options.maxMessageBytes);
    const stderr = new NdjsonDecoder(STDERR_LINE_LIMIT);

    child.stdout.on('data', (chunk: Buffer) => {
      let lines: string[];
      try {
        lines = stdout.push(chunk);
      } catch {
        this.#protocolViolation('IPC_MESSAGE_TOO_LARGE');
        return;
      }
      for (const line of lines) if (line.trim()) this.#onLine(line);
    });

    child.stderr.on('data', (chunk: Buffer) => {
      let lines: string[];
      try {
        lines = stderr.push(chunk);
      } catch {
        this.#pyLogger.warn('oversized stderr line from worker dropped');
        return;
      }
      for (const line of lines) if (line.trim()) this.#onStderr(line);
    });

    child.stdin.on('error', (error) => this.#logger.warn({ err: error }, 'worker stdin error'));

    this.#exited = once(child, 'exit').then(([code, signal]) => {
      this.#onExit(child, code as number | null, signal as NodeJS.Signals | null);
    });
  }

  #onLine(line: string): void {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      this.#protocolViolation('IPC_INVALID_JSON');
      return;
    }
    const parsed = IncomingMessage.safeParse(raw);
    if (!parsed.success) {
      this.#protocolViolation('IPC_INVALID_MESSAGE');
      return;
    }
    const message = parsed.data;
    if (message.kind === 'response') {
      const pending = this.#pending.get(message.id);
      if (!pending) {
        this.#logger.warn({ id: message.id }, 'response for unknown or timed-out request ignored');
        return;
      }
      clearTimeout(pending.timer);
      this.#pending.delete(message.id);
      if (message.ok) pending.resolve(message.result);
      else pending.reject(new FirewallRequestError(message.error.code, `${pending.method} failed: ${message.error.code}`));
    } else if (message.kind === 'request') {
      void this.#serveRequest(message);
    } else if (message.event === 'ready') {
      const ready = ReadyEventData.safeParse(message.data);
      if (ready.success) this.#onReady?.(ready.data);
      else this.#protocolViolation('IPC_INVALID_READY_EVENT');
    } else if (message.event === 'fatal') {
      const fatal = FatalEventData.safeParse(message.data);
      this.#fatal = fatal.success ? fatal.data : { component: 'unknown', reason_code: 'UNKNOWN' };
      this.#logger.error(this.#fatal, 'python worker reported a fatal startup error');
    } else if (message.event === 'stage.progress') {
      const data = message.data;
      if (typeof data.request_id === 'string' && typeof data.stage === 'string' &&
          (data.status === 'running' || data.status === 'success' || data.status === 'failed') &&
          data.summary !== null && typeof data.summary === 'object' && !Array.isArray(data.summary)) {
        try {
          this.#pending.get(data.request_id)?.onEvent?.({ stage: data.stage, status: data.status, summary: data.summary as Record<string, unknown> });
        } catch (error) {
          this.#logger.warn({ err: error }, 'firewall stage listener failed');
        }
      }
    } else {
      this.#logger.debug({ event: message.event }, 'unhandled worker event');
    }
  }

  async #serveRequest(message: RequestMessage): Promise<void> {
    const handler = this.#handlers.get(message.method);
    const log = this.#logger.child({ rpc: message.method, id: message.id });
    const started = performance.now();
    let response: Record<string, unknown>;
    if (!handler) {
      log.error('worker called an unknown core method');
      response = { kind: 'response', id: message.id, ok: false, error: { code: 'METHOD_NOT_FOUND' } };
    } else {
      try {
        const result = await handler(message.params);
        response = { kind: 'response', id: message.id, ok: true, result };
        log.debug({ durationMs: +(performance.now() - started).toFixed(2) }, 'served worker request');
      } catch (error) {
        const code = error instanceof WorkerRpcError ? error.code : 'CORE_HANDLER_FAILED';
        if (!(error instanceof WorkerRpcError)) log.error({ err: error }, 'core handler crashed');
        else log.warn({ code }, 'core handler rejected worker request');
        response = { kind: 'response', id: message.id, ok: false, error: { code } };
      }
    }
    try {
      this.#send(response);
    } catch (error) {
      log.error({ err: error }, 'failed to send response to worker');
    }
  }

  #onStderr(line: string): void {
    let entry: Record<string, unknown> | null = null;
    try {
      const value: unknown = JSON.parse(line);
      if (value && typeof value === 'object' && !Array.isArray(value)) entry = value as Record<string, unknown>;
    } catch {
      /* not a structured log line */
    }
    if (!entry) {
      // Third-party library output (warnings, progress bars).
      this.#pyLogger.warn({ line: line.slice(0, 2000) }, 'unstructured worker stderr');
      return;
    }
    const { level, msg, time: _time, ...fields } = entry;
    const pinoLevel = PY_LEVELS[String(level)] ?? 'info';
    this.#pyLogger[pinoLevel](fields, typeof msg === 'string' ? msg : 'worker log');
  }

  #send(message: Record<string, unknown>): void {
    const child = this.#child;
    if (!child || child.stdin.destroyed || !child.stdin.writable) {
      throw new FirewallError('WORKER_NOT_RUNNING', 'Worker stdin is not writable');
    }
    const payload = JSON.stringify(message);
    if (Buffer.byteLength(payload) > this.#options.maxMessageBytes) {
      throw new FirewallProtocolError('IPC_MESSAGE_TOO_LARGE', 'Outgoing message exceeds the configured limit');
    }
    child.stdin.write(payload + '\n');
  }

  #protocolViolation(code: string): void {
    this.#logger.error({ code }, 'worker protocol violation; terminating worker');
    this.#rejectAll(new FirewallProtocolError(code, `Worker protocol violation: ${code}`));
    void this.#terminate();
  }

  #onExit(child: Child, code: number | null, signal: NodeJS.Signals | null): void {
    if (this.#child !== child) return;
    this.#child = null;
    const expected = this.#state === 'stopping';
    const log = expected ? this.#logger.info.bind(this.#logger) : this.#logger.error.bind(this.#logger);
    log({ code, signal, fatal: this.#fatal ?? undefined }, expected ? 'python worker exited' : 'python worker exited unexpectedly');
    this.#rejectAll(new FirewallWorkerExitedError(code, signal));
    if (!expected && this.#state !== 'starting') this.#state = 'crashed';
  }

  #rejectAll(error: Error): void {
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.#pending.delete(id);
    }
  }

  #waitForReady(child: Child, timeoutMs: number): Promise<ReadyEventData> {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.#onReady = null;
        child.off('exit', onExit);
        child.off('error', onError);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new FirewallStartupError('WORKER_STARTUP_TIMEOUT', `Worker not ready within ${timeoutMs}ms`));
      }, timeoutMs);
      this.#onReady = (ready) => {
        cleanup();
        resolve(ready);
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        cleanup();
        const fatal = this.#fatal;
        reject(
          fatal
            ? new FirewallStartupError(
                fatal.reason_code,
                `Python worker failed to start: component "${fatal.component}" -> ${fatal.reason_code}`,
                fatal.component,
              )
            : new FirewallStartupError(
                'WORKER_EXITED_DURING_STARTUP',
                `Python worker exited during startup (code=${code}, signal=${signal}); see worker logs above`,
              ),
        );
      };
      const onError = (cause: Error) => {
        cleanup();
        reject(new FirewallStartupError('WORKER_SPAWN_FAILED', 'Failed to spawn Python worker', undefined, { cause }));
      };
      child.once('exit', onExit);
      child.once('error', onError);
    });
  }

  async #waitExit(timeoutMs: number): Promise<boolean> {
    if (!this.#child) return true;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
    });
    const exited = this.#exited.then(() => true as const);
    const result = await Promise.race([exited, timeout]);
    clearTimeout(timer);
    return result;
  }

  async #terminate(): Promise<void> {
    const child = this.#child;
    if (!child) return;
    child.kill('SIGTERM');
    if (!(await this.#waitExit(this.#options.shutdownTimeoutMs))) {
      this.#logger.warn({ pid: child.pid }, 'worker ignored SIGTERM; sending SIGKILL');
      child.kill('SIGKILL');
      await this.#waitExit(this.#options.shutdownTimeoutMs);
    }
  }
}
