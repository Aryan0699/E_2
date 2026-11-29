export type LLMMessageRole =
  | "system"
  | "user"
  | "assistant"
  | "tool";

export interface LLMToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface LLMMessage {
  role: LLMMessageRole;
  content: string | null;
  toolCalls?: LLMToolCall[];
  toolCallId?: string;
  name?: string;
}

export interface LLMToolDefinition {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export type LLMToolChoice =
  | "auto"
  | "none"
  | "required"
  | {
      type: "tool";
      name: string;
    };

export interface LLMGenerationRequest {
  model: string;
  messages: LLMMessage[];
  tools?: LLMToolDefinition[];
  toolChoice?: LLMToolChoice;
  temperature?: number;
  maxTokens?: number;
  topP?: number;
  stopSequences?: string[];
  timeoutMs?: number;
  metadata?: Record<string, unknown>;
}

export type LLMFinishReason =
  | "stop"
  | "tool-calls"
  | "length"
  | "content-filter"
  | "error"
  | "other";

export interface LLMTokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens?: number;
  reasoningTokens?: number;
}

export interface LLMGenerationResponse {
  id: string;
  provider: string;
  model: string;
  content: string | null;
  toolCalls: LLMToolCall[];
  finishReason: LLMFinishReason;
  usage?: LLMTokenUsage;
  generatedAt: string;
  providerRequestId?: string;
  metadata?: Record<string, unknown>;
}

export interface LLMProviderCapabilities {
  toolCalling: boolean;
  streaming: boolean;
  structuredOutput: boolean;
  vision: boolean;
}

export interface LLMProvider {
  readonly providerName: string;

  readonly capabilities: LLMProviderCapabilities;

  generate(
    request: LLMGenerationRequest
  ): Promise<LLMGenerationResponse>;
}

export interface LLMProviderErrorDetails {
  provider: string;
  code?: string;
  statusCode?: number;
  requestId?: string;
  retryable: boolean;
  cause?: unknown;
}

export class LLMProviderError extends Error {
  readonly provider: string;
  readonly code?: string;
  readonly statusCode?: number;
  readonly requestId?: string;
  readonly retryable: boolean;
  readonly originalCause?: unknown;

  constructor(
    message: string,
    details: LLMProviderErrorDetails
  ) {
    super(message);

    this.name = "LLMProviderError";
    this.provider = details.provider;
    this.retryable = details.retryable;

    if (details.code !== undefined) {
      this.code = details.code;
    }

    if (details.statusCode !== undefined) {
      this.statusCode = details.statusCode;
    }

    if (details.requestId !== undefined) {
      this.requestId = details.requestId;
    }

    if (details.cause !== undefined) {
      this.originalCause = details.cause;
    }
  }
}