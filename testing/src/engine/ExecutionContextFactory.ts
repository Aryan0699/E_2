
import { randomUUID } from "node:crypto";

import type { ExecutionContext } from "../models/ExecutionContext.js";
import type { InstanceContext } from "../models/InstanceContext.js";
import type { TestCase } from "../models/TestCase.js";
import type { TestRepetition } from "../models/TestRepetition.js";
import type { TestRun } from "../models/Testrun.js";
import { buildRedactionPlan } from "../redaction/SensitiveDataRegistry.js";

export interface ExecutionIdentity {
  userId: string;
  walletAddress: string;
  walletChainId: number;
  applicationInstanceId: string;
  anvilInstanceId: string;
}

export interface ExecutionLLMConfiguration {
  provider: string;
  model: string;
}

export interface ExecutionContextFactoryOptions {
  identityProvider: {
    resolve(input: {
      testCase: TestCase;
      testRun: TestRun;
      repetition: TestRepetition;
      instance: InstanceContext;
    }): Promise<ExecutionIdentity>;
  };

  llmConfigurationProvider: {
    resolve(input: {
      testCase: TestCase;
      testRun: TestRun;
      repetition: TestRepetition;
      instance: InstanceContext;
    }): Promise<ExecutionLLMConfiguration>;
  };

  timeoutMs?: number;
  metadataProvider?: {
    resolve(input: {
      testCase: TestCase;
      testRun: TestRun;
      repetition: TestRepetition;
      instance: InstanceContext;
    }): Promise<Record<string, unknown>>;
  };
}

export class ExecutionContextFactory {
  private readonly options: ExecutionContextFactoryOptions;

  constructor(options: ExecutionContextFactoryOptions) {
    if (!options?.identityProvider) {
      throw new Error("An execution identity provider is required.");
    }

    if (!options.llmConfigurationProvider) {
      throw new Error("An LLM configuration provider is required.");
    }

    if (
      options.timeoutMs !== undefined &&
      (!Number.isSafeInteger(options.timeoutMs) ||
        options.timeoutMs <= 0)
    ) {
      throw new Error("Execution timeout must be a positive integer.");
    }

    this.options = options;
  }

  async create(input: {
    testCase: TestCase;
    testRun: TestRun;
    repetition: TestRepetition;
    instance: InstanceContext;
  }): Promise<ExecutionContext> {
    this.validateInput(input);

    const { testCase, testRun, repetition, instance } = input;

    const [identity, llm, metadata] = await Promise.all([
      this.options.identityProvider.resolve(input),
      this.options.llmConfigurationProvider.resolve(input),
      this.options.metadataProvider?.resolve(input),
    ]);

    this.validateIdentity(identity, instance);
    this.validateLLMConfiguration(llm);

    // Validates expectedRedactions up front so a bad suite fails before the agent is called.
    const redactionPlan = buildRedactionPlan(testCase.expectedRedactions);

    const startedAt = new Date().toISOString();

    const context: ExecutionContext = {
      testRunId: testRun.id,
      testCaseId: testCase.id,
      repetitionId: repetition.id,
      repetitionNumber: repetition.repetitionNumber,
      workerId: instance.workerId,
      userId: identity.userId,
      walletAddress: identity.walletAddress,
      walletChainId: identity.walletChainId,
      startedAt,
      instanceId: instance.id,
      applicationInstanceId: identity.applicationInstanceId,
      anvilInstanceId: identity.anvilInstanceId,
      llm: {
        provider: llm.provider,
        model: llm.model,
      },
      redactionPlan,
      ...(this.options.timeoutMs !== undefined
        ? {
            timeoutMs: this.options.timeoutMs,
            deadlineAt: new Date(
              Date.now() + this.options.timeoutMs,
            ).toISOString(),
          }
        : {}),
      ...(metadata !== undefined ? { metadata } : {}),
    };

    return context;
  }

  private validateInput(input: {
    testCase: TestCase;
    testRun: TestRun;
    repetition: TestRepetition;
    instance: InstanceContext;
  }): void {
    if (!input || typeof input !== "object") {
      throw new Error("Execution context input is required.");
    }

    const { testCase, testRun, repetition, instance } = input;

    if (
      !testCase?.id?.trim() ||
      !testRun?.id?.trim() ||
      !repetition?.id?.trim() ||
      !instance?.id?.trim() ||
      !instance.workerId?.trim()
    ) {
      throw new Error("Execution context contains invalid identifiers.");
    }

    if (
      repetition.testRunId !== testRun.id ||
      repetition.testCaseId !== testCase.id ||
      testRun.testCaseId !== testCase.id
    ) {
      throw new Error(
        "Execution context entities do not belong to the same test execution.",
      );
    }

    if (
      repetition.status !== "running" ||
      !repetition.startedAt
    ) {
      throw new Error(
        "Execution context can only be created for a running repetition.",
      );
    }

    if (
      !Number.isSafeInteger(repetition.repetitionNumber) ||
      repetition.repetitionNumber <= 0
    ) {
      throw new Error("Invalid repetition number.");
    }

    if (instance.status !== "ready" && instance.status !== "busy") {
      throw new Error("Worker instance is not ready for execution.");
    }
  }

  private validateIdentity(
    identity: ExecutionIdentity,
    instance: InstanceContext,
  ): void {
    if (!identity || typeof identity !== "object") {
      throw new Error("Execution identity provider returned no identity.");
    }

    if (
      !identity.userId?.trim() ||
      !identity.walletAddress?.trim() ||
      !identity.applicationInstanceId?.trim() ||
      !identity.anvilInstanceId?.trim()
    ) {
      throw new Error(
        "Execution identity provider returned incomplete identity information.",
      );
    }

    if (
      !Number.isSafeInteger(identity.walletChainId) ||
      identity.walletChainId <= 0
    ) {
      throw new Error("Execution identity contains an invalid wallet chain ID.");
    }

    if (identity.walletChainId !== instance.anvil.chainId) {
      throw new Error(
        "Wallet chain ID does not match the worker's Anvil chain ID.",
      );
    }
  }

  private validateLLMConfiguration(
    llm: ExecutionLLMConfiguration,
  ): void {
    if (
      !llm ||
      typeof llm !== "object" ||
      !llm.provider?.trim() ||
      !llm.model?.trim()
    ) {
      throw new Error(
        "LLM configuration provider returned invalid configuration.",
      );
    }
  }
}
