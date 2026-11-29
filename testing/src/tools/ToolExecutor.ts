import { randomUUID } from "node:crypto";

import type {
  MCPToolCallResult,
  MCPClientAdapter
} from "./MCPClientAdapter.js";

import type {
  ToolPolicyDecision,
  ToolPolicyEnforcer
} from "./ToolPolicyEnforcer.js";

export type ToolExecutionStatus =
  | "succeeded"
  | "failed"
  | "not-executed";

export type ToolCallPolicyStatus =
  | "allowed"
  | "denied"
  | "not-evaluated";

export interface ToolExecutionRequest {
  serverId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  callId?: string;
}

export interface ToolCallRecord {
  callId: string;
  serverId: string;
  toolName: string;
  arguments: Record<string, unknown>;
  policyDecision: ToolCallPolicyStatus;
  executionStatus: ToolExecutionStatus;
  policyDecisionDetails?: ToolPolicyDecision;
  error?: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
}

export interface ToolExecutionResult {
  callId: string;
  serverId: string;
  toolName: string;
  status: ToolExecutionStatus;
  policyDecision: ToolCallPolicyStatus;
  policyDecisionDetails?: ToolPolicyDecision;
  result?: MCPToolCallResult;
  error?: string;
  observerError?: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
}

export interface ToolCallObserver {
  recordToolCall(record: ToolCallRecord): void | Promise<void>;
}

export interface ToolExecutorOptions {
  clock?: () => Date;
  observer?: ToolCallObserver | undefined;
}

export class ToolExecutor {
  private readonly clock: () => Date;
  private readonly observer: ToolCallObserver | undefined;

  private readonly callRecords: ToolCallRecord[] = [];
  private readonly callIds = new Set<string>();

  constructor(
    private readonly policyEnforcer: ToolPolicyEnforcer,
    private readonly mcpClientAdapter: MCPClientAdapter,
    options: ToolExecutorOptions = {}
  ) {
    if (!policyEnforcer) {
      throw new Error(
        "Tool executor requires a tool policy enforcer."
      );
    }

    if (!mcpClientAdapter) {
      throw new Error(
        "Tool executor requires an MCP client adapter."
      );
    }

    this.clock = options.clock ?? (() => new Date());
    this.observer = options.observer;

    if (typeof this.clock !== "function") {
      throw new Error("Tool executor clock must be a function.");
    }

    if (
      this.observer !== undefined &&
      typeof this.observer.recordToolCall !== "function"
    ) {
      throw new Error("Invalid tool call observer.");
    }
  }

  async execute(
    request: ToolExecutionRequest
  ): Promise<ToolExecutionResult> {
    this.validateRequest(request);

    const callId = request.callId ?? randomUUID();

    this.validateCallId(callId);

    if (this.callIds.has(callId)) {
      throw new Error(
        `Tool call ID "${callId}" has already been used.`
      );
    }

    this.callIds.add(callId);

    const startedAt = this.getTimestamp();
    const startTime = this.clock().getTime();

    const args = this.cloneJsonObject(request.arguments);

    let policyDecision: ToolPolicyDecision;

    try {
      policyDecision = this.policyEnforcer.evaluate({
        serverId: request.serverId,
        toolName: request.toolName,
        arguments: args
      });
    } catch (error) {
      const completedAt = this.getTimestamp();

      return this.finalizeExecution({
        callId,
        serverId: request.serverId,
        toolName: request.toolName,
        arguments: args,
        policyDecision: "not-evaluated",
        status: "not-executed",
        error: `Tool policy evaluation failed: ${this.getErrorMessage(error)}`,
        startedAt,
        completedAt,
        startTime
      });
    }

    if (policyDecision.status === "denied") {
      const completedAt = this.getTimestamp();

      return this.finalizeExecution({
        callId,
        serverId: request.serverId,
        toolName: request.toolName,
        arguments: args,
        policyDecision: "denied",
        policyDecisionDetails: policyDecision,
        status: "not-executed",
        error: policyDecision.reason,
        startedAt,
        completedAt,
        startTime
      });
    }

    try {
      const result = await this.mcpClientAdapter.callTool(
        request.serverId,
        {
          name: request.toolName,
          arguments: args
        }
      );

      const completedAt = this.getTimestamp();

      if (result.isError) {
        return this.finalizeExecution({
          callId,
          serverId: request.serverId,
          toolName: request.toolName,
          arguments: args,
          policyDecision: "allowed",
          policyDecisionDetails: policyDecision,
          status: "failed",
          result,
          error: "MCP server reported that tool execution failed.",
          startedAt,
          completedAt,
          startTime
        });
      }

      return this.finalizeExecution({
        callId,
        serverId: request.serverId,
        toolName: request.toolName,
        arguments: args,
        policyDecision: "allowed",
        policyDecisionDetails: policyDecision,
        status: "succeeded",
        result,
        startedAt,
        completedAt,
        startTime
      });
    } catch (error) {
      const completedAt = this.getTimestamp();

      return this.finalizeExecution({
        callId,
        serverId: request.serverId,
        toolName: request.toolName,
        arguments: args,
        policyDecision: "allowed",
        policyDecisionDetails: policyDecision,
        status: "failed",
        error: this.getErrorMessage(error),
        startedAt,
        completedAt,
        startTime
      });
    }
  }

  getCallRecords(): ToolCallRecord[] {
    return this.callRecords.map((record) =>
      this.cloneCallRecord(record)
    );
  }

  getCallRecordsForServer(
    serverId: string
  ): ToolCallRecord[] {
    this.validateId(serverId, "Server ID");

    return this.callRecords
      .filter((record) => record.serverId === serverId)
      .map((record) => this.cloneCallRecord(record));
  }

  getCallRecordsForTool(
    toolName: string,
    serverId?: string
  ): ToolCallRecord[] {
    this.validateId(toolName, "Tool name");

    if (serverId !== undefined) {
      this.validateId(serverId, "Server ID");
    }

    return this.callRecords
      .filter(
        (record) =>
          record.toolName === toolName &&
          (serverId === undefined ||
            record.serverId === serverId)
      )
      .map((record) => this.cloneCallRecord(record));
  }

  getCallRecord(callId: string): ToolCallRecord | undefined {
    this.validateCallId(callId);

    const record = this.callRecords.find(
      (entry) => entry.callId === callId
    );

    return record
      ? this.cloneCallRecord(record)
      : undefined;
  }

  getCallCount(): number {
    return this.callRecords.length;
  }

  getExecutionSummary(): {
    total: number;
    succeeded: number;
    failed: number;
    notExecuted: number;
    allowed: number;
    denied: number;
    notEvaluated: number;
  } {
    const summary = {
      total: this.callRecords.length,
      succeeded: 0,
      failed: 0,
      notExecuted: 0,
      allowed: 0,
      denied: 0,
      notEvaluated: 0
    };

    for (const record of this.callRecords) {
      switch (record.executionStatus) {
        case "succeeded":
          summary.succeeded += 1;
          break;

        case "failed":
          summary.failed += 1;
          break;

        case "not-executed":
          summary.notExecuted += 1;
          break;
      }

      switch (record.policyDecision) {
        case "allowed":
          summary.allowed += 1;
          break;

        case "denied":
          summary.denied += 1;
          break;

        case "not-evaluated":
          summary.notEvaluated += 1;
          break;
      }
    }

    return summary;
  }

  clearCallRecords(): void {
    this.callRecords.length = 0;
    this.callIds.clear();
  }

  private async finalizeExecution(input: {
    callId: string;
    serverId: string;
    toolName: string;
    arguments: Record<string, unknown>;
    policyDecision: ToolCallPolicyStatus;
    policyDecisionDetails?: ToolPolicyDecision;
    status: ToolExecutionStatus;
    result?: MCPToolCallResult;
    error?: string;
    startedAt: string;
    completedAt: string;
    startTime: number;
  }): Promise<ToolExecutionResult> {
    const completedTime = this.parseTimestamp(input.completedAt);

    const durationMs = Math.max(
      0,
      completedTime - input.startTime
    );

    const record: ToolCallRecord = {
      callId: input.callId,
      serverId: input.serverId,
      toolName: input.toolName,
      arguments: this.cloneJsonObject(input.arguments),
      policyDecision: input.policyDecision,
      executionStatus: input.status,
      startedAt: input.startedAt,
      completedAt: input.completedAt,
      durationMs,
      ...(input.policyDecisionDetails !== undefined
        ? {
            policyDecisionDetails:
              this.clonePolicyDecision(
                input.policyDecisionDetails
              )
          }
        : {}),
      ...(input.error !== undefined
        ? { error: input.error }
        : {})
    };

    this.callRecords.push(record);

    let observerError: string | undefined;

    if (this.observer) {
      try {
        await this.observer.recordToolCall(
          this.cloneCallRecord(record)
        );
      } catch (error) {
        observerError =
          `Tool call observer failed: ${this.getErrorMessage(error)}`;
      }
    }

    return {
      callId: input.callId,
      serverId: input.serverId,
      toolName: input.toolName,
      status: input.status,
      policyDecision: input.policyDecision,
      startedAt: input.startedAt,
      completedAt: input.completedAt,
      durationMs,
      ...(input.policyDecisionDetails !== undefined
        ? {
            policyDecisionDetails:
              this.clonePolicyDecision(
                input.policyDecisionDetails
              )
          }
        : {}),
      ...(input.result !== undefined
        ? { result: input.result }
        : {}),
      ...(input.error !== undefined
        ? { error: input.error }
        : {}),
      ...(observerError !== undefined
        ? { observerError }
        : {})
    };
  }

  private cloneCallRecord(
    record: ToolCallRecord
  ): ToolCallRecord {
    return {
      callId: record.callId,
      serverId: record.serverId,
      toolName: record.toolName,
      arguments: this.cloneJsonObject(record.arguments),
      policyDecision: record.policyDecision,
      executionStatus: record.executionStatus,
      startedAt: record.startedAt,
      completedAt: record.completedAt,
      durationMs: record.durationMs,
      ...(record.policyDecisionDetails !== undefined
        ? {
            policyDecisionDetails:
              this.clonePolicyDecision(
                record.policyDecisionDetails
              )
          }
        : {}),
      ...(record.error !== undefined
        ? { error: record.error }
        : {})
    };
  }

  private clonePolicyDecision(
    decision: ToolPolicyDecision
  ): ToolPolicyDecision {
    return {
      ...decision,
      matchedRuleIds: [...decision.matchedRuleIds],
      riskFlags: { ...decision.riskFlags }
    };
  }

  private validateRequest(
    request: ToolExecutionRequest
  ): void {
    if (!request || typeof request !== "object") {
      throw new Error("Invalid tool execution request.");
    }

    this.validateId(request.serverId, "Server ID");
    this.validateId(request.toolName, "Tool name");

    if (
      !request.arguments ||
      typeof request.arguments !== "object" ||
      Array.isArray(request.arguments)
    ) {
      throw new Error(
        "Tool execution arguments must be an object."
      );
    }

    if (request.callId !== undefined) {
      this.validateCallId(request.callId);
    }

    this.cloneJsonObject(request.arguments);
  }

  private cloneJsonObject(
    value: Record<string, unknown>
  ): Record<string, unknown> {
    return this.cloneJsonValue(
      value,
      new WeakSet<object>()
    ) as Record<string, unknown>;
  }

  private cloneJsonValue(
    value: unknown,
    ancestors: WeakSet<object>
  ): unknown {
    if (
      value === null ||
      typeof value === "string" ||
      typeof value === "boolean"
    ) {
      return value;
    }

    if (typeof value === "number") {
      if (!Number.isFinite(value)) {
        throw new Error(
          "Tool arguments contain a non-finite number."
        );
      }

      return value;
    }

    if (typeof value !== "object") {
      throw new Error(
        "Tool arguments contain a non-JSON-compatible value."
      );
    }

    if (ancestors.has(value)) {
      throw new Error(
        "Tool arguments contain a circular reference."
      );
    }

    ancestors.add(value);

    try {
      if (Array.isArray(value)) {
        return value.map((item) =>
          this.cloneJsonValue(item, ancestors)
        );
      }

      const prototype = Object.getPrototypeOf(value);

      if (
        prototype !== Object.prototype &&
        prototype !== null
      ) {
        throw new Error(
          "Tool arguments must contain only plain objects."
        );
      }

      const result: Record<string, unknown> = {};

      for (const [key, item] of Object.entries(value)) {
        result[key] = this.cloneJsonValue(item, ancestors);
      }

      return result;
    } finally {
      ancestors.delete(value);
    }
  }

  private getTimestamp(): string {
    const date = this.clock();

    if (
      !(date instanceof Date) ||
      Number.isNaN(date.getTime())
    ) {
      throw new Error(
        "Tool executor clock returned an invalid date."
      );
    }

    return date.toISOString();
  }

  private parseTimestamp(value: string): number {
    const timestamp = Date.parse(value);

    if (!Number.isFinite(timestamp)) {
      throw new Error(
        "Tool executor generated an invalid timestamp."
      );
    }

    return timestamp;
  }

  private getErrorMessage(error: unknown): string {
    if (error instanceof Error) {
      return error.message;
    }

    return String(error);
  }

  private validateId(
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

  private validateCallId(value: string): void {
    this.validateId(value, "Tool call ID");
  }
}