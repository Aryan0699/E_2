export type AgentJSONPrimitive =
  | string
  | number
  | boolean
  | null;

export type AgentJSONValue =
  | AgentJSONPrimitive
  | AgentJSONValue[]
  | {
      [key: string]: AgentJSONValue;
    };

export type AgentExecutionStatus =
  | "completed"
  | "failed"
  | "cancelled"
  | "timed-out";

export interface AgentDescriptor {
  id: string;
  name: string;
  version?: string;
  description?: string;
  capabilities: AgentCapabilities;
  metadata?: Record<string, AgentJSONValue>;
}

export interface AgentCapabilities {
  supportsConversationContext: boolean;
  supportsMultipleTurns: boolean;
  supportsToolCalling: boolean;
  supportsCancellation: boolean;
  supportsSessionIsolation: boolean;
}

export interface AgentSessionRequest {
  testRunId: string;
  testCaseId: string;
  repetitionId: string;
  workerId: string;
  executionId: string;
  metadata?: Record<string, AgentJSONValue>;
}

export interface AgentExecutionRequest {
  userMessage: string;
  context?: Record<string, AgentJSONValue>;
  metadata?: Record<string, AgentJSONValue>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AgentExecutionResult {
  status: AgentExecutionStatus;
  response: string | null;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  error?: AgentExecutionError;
  metadata?: Record<string, AgentJSONValue>;
}

export interface AgentExecutionError {
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, AgentJSONValue>;
}

export interface AgentSession {
  readonly sessionId: string;

  execute(
    request: AgentExecutionRequest
  ): Promise<AgentExecutionResult>;

  close(): Promise<void>;
}

export interface AgentAdapter {
  readonly adapterName: string;

  getDescriptor(): Promise<AgentDescriptor>;

  createSession(
    request: AgentSessionRequest
  ): Promise<AgentSession>;
}

export interface AgentAdapterErrorDetails {
  code: string;
  retryable: boolean;
  cause?: unknown;
  metadata?: Record<string, AgentJSONValue>;
}

export class AgentAdapterError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly originalCause?: unknown;
  readonly metadata?: Record<string, AgentJSONValue>;

  constructor(
    message: string,
    details: AgentAdapterErrorDetails
  ) {
    super(message);

    this.name = "AgentAdapterError";
    this.code = details.code;
    this.retryable = details.retryable;

    if (details.cause !== undefined) {
      this.originalCause = details.cause;
    }

    if (details.metadata !== undefined) {
      this.metadata = details.metadata;
    }

    Object.setPrototypeOf(this, new.target.prototype);
  }
}