/** Base class: every firewall failure carries a stable, loggable code. */
export class FirewallError extends Error {
  constructor(
    readonly code: string,
    message?: string,
    options?: { cause?: unknown },
  ) {
    super(message ?? code, options);
    this.name = new.target.name;
  }
}

/** The worker could not be started or did not become ready. */
export class FirewallStartupError extends FirewallError {
  constructor(
    code: string,
    message: string,
    readonly component?: string,
    options?: { cause?: unknown },
  ) {
    super(code, message, options);
  }
}

/** The worker exited while requests were pending or before it was ready. */
export class FirewallWorkerExitedError extends FirewallError {
  constructor(
    readonly exitCode: number | null,
    readonly signal: NodeJS.Signals | null,
  ) {
    super('WORKER_EXITED', `Python worker exited (code=${exitCode}, signal=${signal})`);
  }
}

export class FirewallTimeoutError extends FirewallError {
  constructor(
    readonly method: string,
    readonly timeoutMs: number,
  ) {
    super('WORKER_TIMEOUT', `${method} did not complete within ${timeoutMs}ms`);
  }
}

/** The worker violated the wire protocol (bad JSON, oversize line, bad shape). */
export class FirewallProtocolError extends FirewallError {}

/** The worker handled the request but returned an error code. */
export class FirewallRequestError extends FirewallError {}

/** Thrown by core-side RPC handlers to return a specific code to Python. */
export class WorkerRpcError extends FirewallError {}
