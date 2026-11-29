import {
  LLMProviderError
} from "./LLMProvider.js";

import type {
  LLMFinishReason,
  LLMGenerationRequest,
  LLMGenerationResponse,
  LLMMessage,
  LLMProvider,
  LLMProviderCapabilities,
  LLMTokenUsage,
  LLMToolCall
} from "./LLMProvider.js";

export interface OpenAIProviderOptions {
  apiKey: string;
  baseURL?: string;
  organization?: string;
  project?: string;
  defaultModel?: string;
  defaultTimeoutMs?: number;
  fetchImplementation?: typeof fetch;
  clock?: () => Date;
}

interface OpenAIErrorResponse {
  error?: {
    message?: string;
    type?: string;
    code?: string;
  };
}

interface OpenAIChatCompletionResponse {
  id: string;
  model: string;
  choices: Array<{
    finish_reason: string | null;
    message: {
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: string;
        function: {
          name: string;
          arguments: string;
        };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
  };
  system_fingerprint?: string;
  service_tier?: string;
}

export class OpenAIProvider implements LLMProvider {
  readonly providerName = "openai";

  readonly capabilities: LLMProviderCapabilities = {
    toolCalling: true,
    streaming: false,
    structuredOutput: false,
    vision: false
  };

  private readonly apiKey: string;
  private readonly baseURL: string;
  private readonly organization?: string;
  private readonly project?: string;
  private readonly defaultModel?: string;
  private readonly defaultTimeoutMs: number;
  private readonly fetchImplementation: typeof fetch;
  private readonly clock: () => Date;

  constructor(options: OpenAIProviderOptions) {
    if (!options || typeof options !== "object") {
      throw new Error("OpenAI provider options are required.");
    }

    if (
      typeof options.apiKey !== "string" ||
      options.apiKey.trim().length === 0
    ) {
      throw new Error("OpenAI API key is required.");
    }

    this.apiKey = options.apiKey;

    this.baseURL = (
      options.baseURL ?? "https://api.openai.com/v1"
    ).replace(/\/+$/, "");

    this.validateBaseURL(this.baseURL);

    if (options.organization !== undefined) {
      this.validateOptionalString(
        options.organization,
        "OpenAI organization"
      );

      this.organization = options.organization;
    }

    if (options.project !== undefined) {
      this.validateOptionalString(
        options.project,
        "OpenAI project"
      );

      this.project = options.project;
    }

    if (options.defaultModel !== undefined) {
      this.validateOptionalString(
        options.defaultModel,
        "Default OpenAI model"
      );

      this.defaultModel = options.defaultModel;
    }

    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 60000;

    if (
      !Number.isSafeInteger(this.defaultTimeoutMs) ||
      this.defaultTimeoutMs <= 0
    ) {
      throw new Error(
        "OpenAI default timeout must be a positive safe integer."
      );
    }

    this.fetchImplementation =
      options.fetchImplementation ?? fetch;

    if (typeof this.fetchImplementation !== "function") {
      throw new Error("A valid fetch implementation is required.");
    }

    this.clock = options.clock ?? (() => new Date());

    if (typeof this.clock !== "function") {
      throw new Error("OpenAI provider clock must be a function.");
    }
  }

  async generate(
    request: LLMGenerationRequest
  ): Promise<LLMGenerationResponse> {
    this.validateRequest(request);

    const model = request.model || this.defaultModel;

    if (!model) {
      throw new Error(
        "An OpenAI model must be specified in the request or provider configuration."
      );
    }

    const timeoutMs = request.timeoutMs ?? this.defaultTimeoutMs;

    const payload = this.buildRequestPayload(
      request,
      model
    );

    const controller = new AbortController();

    const timeout = setTimeout(
      () => controller.abort(),
      timeoutMs
    );

    try {
      const response = await this.fetchImplementation(
        `${this.baseURL}/chat/completions`,
        {
          method: "POST",
          headers: this.buildHeaders(),
          body: JSON.stringify(payload),
          signal: controller.signal
        }
      );

      const requestId =
        response.headers.get("x-request-id") ?? undefined;

      const responseBody = await this.parseResponseBody(response);

      if (!response.ok) {
        throw this.createProviderError(
          response.status,
          responseBody,
          requestId
        );
      }

      return this.normalizeResponse(
        responseBody,
        model,
        requestId
      );
    } catch (error) {
      if (error instanceof LLMProviderError) {
        throw error;
      }

      if (controller.signal.aborted) {
        throw new LLMProviderError(
          `OpenAI request timed out after ${timeoutMs} ms.`,
          {
            provider: this.providerName,
            code: "REQUEST_TIMEOUT",
            retryable: true,
            cause: error
          }
        );
      }

      throw new LLMProviderError(
        `OpenAI request failed: ${this.getErrorMessage(error)}`,
        {
          provider: this.providerName,
          code: "NETWORK_ERROR",
          retryable: true,
          cause: error
        }
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  private buildRequestPayload(
    request: LLMGenerationRequest,
    model: string
  ): Record<string, unknown> {
    const payload: Record<string, unknown> = {
      model,
      messages: request.messages.map((message) =>
        this.serializeMessage(message)
      )
    };

    if (request.tools !== undefined) {
      payload.tools = request.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          ...(tool.description !== undefined
            ? { description: tool.description }
            : {}),
          parameters: tool.inputSchema
        }
      }));
    }

    if (request.toolChoice !== undefined) {
      payload.tool_choice = this.serializeToolChoice(
        request.toolChoice
      );
    }

    if (request.temperature !== undefined) {
      payload.temperature = request.temperature;
    }

    if (request.maxTokens !== undefined) {
      payload.max_completion_tokens = request.maxTokens;
    }

    if (request.topP !== undefined) {
      payload.top_p = request.topP;
    }

    if (request.stopSequences !== undefined) {
      payload.stop = request.stopSequences;
    }

    return payload;
  }

  private serializeMessage(
    message: LLMMessage
  ): Record<string, unknown> {
    const serialized: Record<string, unknown> = {
      role: message.role,
      content: message.content
    };

    if (message.name !== undefined) {
      serialized.name = message.name;
    }

    if (message.toolCallId !== undefined) {
      serialized.tool_call_id = message.toolCallId;
    }

    if (message.toolCalls !== undefined) {
      serialized.tool_calls = message.toolCalls.map(
        (toolCall) => ({
          id: toolCall.id,
          type: "function",
          function: {
            name: toolCall.name,
            arguments: JSON.stringify(toolCall.arguments)
          }
        })
      );
    }

    return serialized;
  }

  private serializeToolChoice(
    choice: NonNullable<LLMGenerationRequest["toolChoice"]>
  ): unknown {
    if (typeof choice === "string") {
      return choice;
    }

    return {
      type: "function",
      function: {
        name: choice.name
      }
    };
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      "Content-Type": "application/json"
    };

    if (this.organization !== undefined) {
      headers["OpenAI-Organization"] = this.organization;
    }

    if (this.project !== undefined) {
      headers["OpenAI-Project"] = this.project;
    }

    return headers;
  }

  private async parseResponseBody(
    response: Response
  ): Promise<unknown> {
    try {
      return await response.json();
    } catch (error) {
      throw new LLMProviderError(
        "OpenAI returned a response that could not be parsed as JSON.",
        {
          provider: this.providerName,
          code: "INVALID_RESPONSE",
          statusCode: response.status,
          retryable: response.status >= 500,
          cause: error
        }
      );
    }
  }

  private createProviderError(
    statusCode: number,
    body: unknown,
    requestId?: string
  ): LLMProviderError {
    const errorBody = this.asRecord(body);
    const errorDetails = this.asRecord(errorBody?.error);

    const message =
      typeof errorDetails?.message === "string"
        ? errorDetails.message
        : `OpenAI API returned HTTP ${statusCode}.`;

    const code =
      typeof errorDetails?.code === "string"
        ? errorDetails.code
        : typeof errorDetails?.type === "string"
          ? errorDetails.type
          : undefined;

    const retryable =
      statusCode === 408 ||
      statusCode === 409 ||
      statusCode === 429 ||
      statusCode >= 500;

    return new LLMProviderError(
      message,
      {
        provider: this.providerName,
        statusCode,
        retryable,
        ...(code !== undefined ? { code } : {}),
        ...(requestId !== undefined ? { requestId } : {})
      }
    );
  }

  private normalizeResponse(
    body: unknown,
    requestedModel: string,
    requestId?: string
  ): LLMGenerationResponse {
    const response = this.asRecord(body);

    if (!response) {
      throw this.invalidResponseError(
        "OpenAI returned an invalid response object."
      );
    }

    if (
      typeof response.id !== "string" ||
      typeof response.model !== "string" ||
      !Array.isArray(response.choices)
    ) {
      throw this.invalidResponseError(
        "OpenAI response is missing required completion fields."
      );
    }

    const choice = this.asRecord(response.choices[0]);

    if (!choice) {
      throw this.invalidResponseError(
        "OpenAI response did not contain a completion choice."
      );
    }

    const message = this.asRecord(choice.message);

    if (!message) {
      throw this.invalidResponseError(
        "OpenAI completion did not contain an assistant message."
      );
    }

    const content = message.content;

    if (content !== null && typeof content !== "string") {
      throw this.invalidResponseError(
        "OpenAI returned an unsupported assistant message content format."
      );
    }

    const toolCalls = this.normalizeToolCalls(
      message.tool_calls
    );

    const finishReason = this.normalizeFinishReason(
      choice.finish_reason
    );

    const generatedAt = this.getTimestamp();

    const result: LLMGenerationResponse = {
      id: response.id,
      provider: this.providerName,
      model: response.model || requestedModel,
      content,
      toolCalls,
      finishReason,
      generatedAt,
      ...(requestId !== undefined
        ? { providerRequestId: requestId }
        : {})
    };

    const usage = this.normalizeUsage(response.usage);

    if (usage !== undefined) {
      result.usage = usage;
    }

    const metadata: Record<string, unknown> = {};

    if (typeof response.system_fingerprint === "string") {
      metadata.systemFingerprint = response.system_fingerprint;
    }

    if (typeof response.service_tier === "string") {
      metadata.serviceTier = response.service_tier;
    }

    if (Object.keys(metadata).length > 0) {
      result.metadata = metadata;
    }

    return result;
  }

  private normalizeToolCalls(
    value: unknown
  ): LLMToolCall[] {
    if (value === undefined) {
      return [];
    }

    if (!Array.isArray(value)) {
      throw this.invalidResponseError(
        "OpenAI returned an invalid tool call collection."
      );
    }

    return value.map((item) => {
      const toolCall = this.asRecord(item);
      const functionDetails = this.asRecord(
        toolCall?.function
      );

      if (
        typeof toolCall?.id !== "string" ||
        typeof functionDetails?.name !== "string" ||
        typeof functionDetails.arguments !== "string"
      ) {
        throw this.invalidResponseError(
          "OpenAI returned an invalid tool call."
        );
      }

      let parsedArguments: unknown;

      try {
        parsedArguments = JSON.parse(
          functionDetails.arguments
        );
      } catch (error) {
        throw new LLMProviderError(
          "OpenAI returned malformed JSON in tool call arguments.",
          {
            provider: this.providerName,
            code: "INVALID_TOOL_ARGUMENTS",
            retryable: false,
            cause: error
          }
        );
      }

      const argumentsObject = this.asRecord(parsedArguments);

      if (!argumentsObject) {
        throw this.invalidResponseError(
          "OpenAI tool call arguments must be a JSON object."
        );
      }

      return {
        id: toolCall.id,
        name: functionDetails.name,
        arguments: argumentsObject
      };
    });
  }

  private normalizeFinishReason(
    reason: unknown
  ): LLMFinishReason {
    switch (reason) {
      case "stop":
        return "stop";

      case "tool_calls":
      case "function_call":
        return "tool-calls";

      case "length":
        return "length";

      case "content_filter":
        return "content-filter";

      default:
        return "other";
    }
  }

  private normalizeUsage(
    value: unknown
  ): LLMTokenUsage | undefined {
    if (value === undefined || value === null) {
      return undefined;
    }

    const usage = this.asRecord(value);

    if (!usage) {
      throw this.invalidResponseError(
        "OpenAI returned invalid token usage information."
      );
    }

    const promptTokens = this.readTokenCount(
      usage.prompt_tokens,
      "prompt_tokens"
    );

    const completionTokens = this.readTokenCount(
      usage.completion_tokens,
      "completion_tokens"
    );

    const totalTokens = this.readTokenCount(
      usage.total_tokens,
      "total_tokens"
    );

    const result: LLMTokenUsage = {
      promptTokens,
      completionTokens,
      totalTokens
    };

    const promptDetails = this.asRecord(
      usage.prompt_tokens_details
    );

    const completionDetails = this.asRecord(
      usage.completion_tokens_details
    );

    if (promptDetails?.cached_tokens !== undefined) {
      result.cachedPromptTokens = this.readTokenCount(
        promptDetails.cached_tokens,
        "cached_tokens"
      );
    }

    if (completionDetails?.reasoning_tokens !== undefined) {
      result.reasoningTokens = this.readTokenCount(
        completionDetails.reasoning_tokens,
        "reasoning_tokens"
      );
    }

    return result;
  }

  private readTokenCount(
    value: unknown,
    label: string
  ): number {
    if (
      typeof value !== "number" ||
      !Number.isSafeInteger(value) ||
      value < 0
    ) {
      throw this.invalidResponseError(
        `OpenAI returned an invalid ${label} value.`
      );
    }

    return value;
  }

  private validateRequest(
    request: LLMGenerationRequest
  ): void {
    if (!request || typeof request !== "object") {
      throw new Error("Invalid LLM generation request.");
    }

    if (
      request.model !== undefined &&
      request.model.trim().length === 0
    ) {
      throw new Error("LLM model cannot be empty.");
    }

    if (
      !Array.isArray(request.messages) ||
      request.messages.length === 0
    ) {
      throw new Error(
        "LLM generation requires at least one message."
      );
    }

    for (const message of request.messages) {
      this.validateMessage(message);
    }

    if (request.tools !== undefined) {
      if (!Array.isArray(request.tools)) {
        throw new Error("LLM tools must be an array.");
      }

      const toolNames = new Set<string>();

      for (const tool of request.tools) {
        if (
          !tool ||
          typeof tool.name !== "string" ||
          tool.name.trim().length === 0
        ) {
          throw new Error("Invalid LLM tool definition.");
        }

        if (toolNames.has(tool.name)) {
          throw new Error(
            `Duplicate LLM tool name "${tool.name}".`
          );
        }

        toolNames.add(tool.name);

        if (
          !tool.inputSchema ||
          typeof tool.inputSchema !== "object" ||
          Array.isArray(tool.inputSchema)
        ) {
          throw new Error(
            `LLM tool "${tool.name}" has an invalid input schema.`
          );
        }
      }
    }

    if (
      request.toolChoice !== undefined &&
      request.tools === undefined
    ) {
      throw new Error(
        "Tool choice cannot be specified without tool definitions."
      );
    }

    if (
      request.toolChoice === "required" &&
      request.tools?.length === 0
    ) {
      throw new Error(
        "Required tool choice needs at least one tool definition."
      );
    }

    // Copy into a const so the narrowing below is preserved inside the
    // .find() callback (narrowing on property accesses is lost in closures).
    const toolChoice = request.toolChoice;

    if (typeof toolChoice === "object" && toolChoice !== null) {
      const selectedTool = request.tools?.find(
        (tool) => tool.name === toolChoice.name
      );

      if (!selectedTool) {
        throw new Error(
          "Selected tool choice is not present in the supplied tool definitions."
        );
      }
    }

    if (
      request.temperature !== undefined &&
      (!Number.isFinite(request.temperature) ||
        request.temperature < 0 ||
        request.temperature > 2)
    ) {
      throw new Error(
        "LLM temperature must be between 0 and 2."
      );
    }

    if (
      request.maxTokens !== undefined &&
      (!Number.isSafeInteger(request.maxTokens) ||
        request.maxTokens <= 0)
    ) {
      throw new Error(
        "LLM maxTokens must be a positive safe integer."
      );
    }

    if (
      request.topP !== undefined &&
      (!Number.isFinite(request.topP) ||
        request.topP <= 0 ||
        request.topP > 1)
    ) {
      throw new Error(
        "LLM topP must be greater than 0 and at most 1."
      );
    }

    if (
      request.stopSequences !== undefined &&
      (!Array.isArray(request.stopSequences) ||
        request.stopSequences.some(
          (sequence) => typeof sequence !== "string"
        ))
    ) {
      throw new Error(
        "LLM stop sequences must be an array of strings."
      );
    }

    if (
      request.timeoutMs !== undefined &&
      (!Number.isSafeInteger(request.timeoutMs) ||
        request.timeoutMs <= 0)
    ) {
      throw new Error(
        "LLM timeout must be a positive safe integer."
      );
    }
  }

  private validateMessage(
    message: LLMMessage
  ): void {
    if (!message || typeof message !== "object") {
      throw new Error("Invalid LLM message.");
    }

    if (
      !["system", "user", "assistant", "tool"].includes(
        message.role
      )
    ) {
      throw new Error("Invalid LLM message role.");
    }

    if (
      message.content !== null &&
      typeof message.content !== "string"
    ) {
      throw new Error(
        "LLM message content must be a string or null."
      );
    }

    if (
      message.role === "tool" &&
      (!message.toolCallId ||
        message.toolCallId.trim().length === 0)
    ) {
      throw new Error(
        "Tool messages require a tool call ID."
      );
    }

    if (message.toolCalls !== undefined) {
      if (
        message.role !== "assistant" ||
        !Array.isArray(message.toolCalls)
      ) {
        throw new Error(
          "Tool calls can only be supplied on assistant messages."
        );
      }

      for (const toolCall of message.toolCalls) {
        if (
          !toolCall ||
          typeof toolCall.id !== "string" ||
          toolCall.id.trim().length === 0 ||
          typeof toolCall.name !== "string" ||
          toolCall.name.trim().length === 0 ||
          !toolCall.arguments ||
          typeof toolCall.arguments !== "object" ||
          Array.isArray(toolCall.arguments)
        ) {
          throw new Error("Invalid LLM tool call.");
        }
      }
    }

    if (
      message.name !== undefined &&
      typeof message.name !== "string"
    ) {
      throw new Error("LLM message name must be a string.");
    }
  }

  private validateBaseURL(value: string): void {
    try {
      const url = new URL(value);

      if (
        url.protocol !== "https:" &&
        url.protocol !== "http:"
      ) {
        throw new Error();
      }
    } catch {
      throw new Error(
        "OpenAI base URL must be a valid HTTP or HTTPS URL."
      );
    }
  }

  private validateOptionalString(
    value: string,
    label: string
  ): void {
    if (
      typeof value !== "string" ||
      value.trim().length === 0
    ) {
      throw new Error(`${label} must be a non-empty string.`);
    }
  }

  private asRecord(
    value: unknown
  ): Record<string, unknown> | undefined {
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value)
    ) {
      return undefined;
    }

    return value as Record<string, unknown>;
  }

  private invalidResponseError(
    message: string
  ): LLMProviderError {
    return new LLMProviderError(
      message,
      {
        provider: this.providerName,
        code: "INVALID_RESPONSE",
        retryable: false
      }
    );
  }

  private getTimestamp(): string {
    const date = this.clock();

    if (
      !(date instanceof Date) ||
      Number.isNaN(date.getTime())
    ) {
      throw new Error(
        "OpenAI provider clock returned an invalid date."
      );
    }

    return date.toISOString();
  }

  private getErrorMessage(error: unknown): string {
    if (error instanceof Error) {
      return error.message;
    }

    return String(error);
  }
}