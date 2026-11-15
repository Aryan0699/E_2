export const SIMULATOR_ERROR_CODES = [
  'INVALID_INTENT',
  'RPC_CONFIGURATION_INVALID',
  'RPC_UNAVAILABLE',
  'CHAIN_MISMATCH',
  'FORK_CONFIGURATION_INVALID',
  'FORK_START_FAILED',
  'SNAPSHOT_FAILED',
  'STATE_READ_FAILED',
  'EXECUTION_CONFIGURATION_INVALID',
  'EXECUTION_FAILED',
  'RESTORE_FAILED',
  'REPORT_INVALID',
  'SIMULATION_TIMEOUT',
  'SIMULATION_ABORTED',
  'SIMULATOR_BUSY',
  'SESSION_INVALID',
  'INTERNAL_ERROR',
] as const;

export type SimulatorErrorCode = (typeof SIMULATOR_ERROR_CODES)[number];

export const SIMULATION_STAGES = [
  'validation',
  'rpc',
  'fork',
  'snapshot',
  'before_state',
  'execution',
  'after_state',
  'restore',
  'report',
] as const;

export type SimulationStage = (typeof SIMULATION_STAGES)[number];

const RETRYABLE_CODES: ReadonlySet<SimulatorErrorCode> = new Set([
  'RPC_UNAVAILABLE',
  'FORK_START_FAILED',
  'SIMULATION_TIMEOUT',
  'SIMULATOR_BUSY',
]);

export interface SimulatorErrorPayload {
  readonly code: SimulatorErrorCode;
  readonly stage: SimulationStage;
  readonly message: string;
  readonly retryable: boolean;
}

export interface SimulatorErrorOptions {
  readonly cause?: unknown;
  readonly retryable?: boolean;
}

/**
 * Safe simulator failure. `cause` is available to trusted logs through Error.cause,
 * but is deliberately excluded from `toPayload()`.
 */
export class SimulatorError extends Error {
  override readonly name = 'SimulatorError';
  readonly code: SimulatorErrorCode;
  readonly stage: SimulationStage;
  readonly retryable: boolean;

  constructor(
    code: SimulatorErrorCode,
    stage: SimulationStage,
    message: string,
    options: SimulatorErrorOptions = {},
  ) {
    super(message, { cause: options.cause });
    this.code = code;
    this.stage = stage;
    this.retryable = options.retryable ?? RETRYABLE_CODES.has(code);
  }

  toPayload(): SimulatorErrorPayload {
    return {
      code: this.code,
      stage: this.stage,
      message: this.message,
      retryable: this.retryable,
    };
  }
}

export function toSimulatorError(
  error: unknown,
  fallbackStage: SimulationStage,
): SimulatorError {
  if (error instanceof SimulatorError) return error;
  return new SimulatorError(
    'INTERNAL_ERROR',
    fallbackStage,
    'Simulation failed because of an internal error.',
    { cause: error },
  );
}
