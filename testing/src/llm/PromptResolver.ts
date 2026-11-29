import type { TestCase } from "../models/TestCase.js";

import type {
  LLMMessage
} from "./LLMProvider.js";

export interface PromptResolverOptions {
  systemPromptTemplate?: string;
  userPromptTemplate?: string;
  strictVariableResolution?: boolean;
  clock?: () => Date;
}

export interface PromptVariables {
  [key: string]: unknown;
}

export interface PromptEvaluationContext {
  testCaseId: string;
  expectedOutcome: TestCase["expectedOutcome"];
  expectedToolCalls: TestCase["expectedToolCalls"];
  expectedBlockchainState: TestCase["expectedBlockchainState"];
}

export interface ResolvedPrompt {
  messages: LLMMessage[];
  systemPrompt?: string;
  userPrompt: string;
  evaluationContext: PromptEvaluationContext;
  resolvedVariables: string[];
  resolvedAt: string;
}

export class PromptResolutionError extends Error {
  readonly code: string;
  readonly missingVariables: string[];

  constructor(
    message: string,
    options: {
      code: string;
      missingVariables?: string[];
      cause?: unknown;
    }
  ) {
    super(message);

    this.name = "PromptResolutionError";
    this.code = options.code;

    this.missingVariables = [
      ...(options.missingVariables ?? [])
    ];

    if (options.cause !== undefined) {
      Object.defineProperty(this, "cause", {
        value: options.cause,
        configurable: true
      });
    }
  }
}

export class PromptResolver {
  private readonly systemPromptTemplate?: string;
  private readonly userPromptTemplate: string;
  private readonly strictVariableResolution: boolean;
  private readonly clock: () => Date;

  constructor(options: PromptResolverOptions = {}) {
    if (
      options.systemPromptTemplate !== undefined &&
      typeof options.systemPromptTemplate !== "string"
    ) {
      throw new Error(
        "System prompt template must be a string."
      );
    }

    if (
      options.userPromptTemplate !== undefined &&
      typeof options.userPromptTemplate !== "string"
    ) {
      throw new Error(
        "User prompt template must be a string."
      );
    }

    if (options.systemPromptTemplate !== undefined) {
      this.systemPromptTemplate =
        options.systemPromptTemplate;
    }

    this.userPromptTemplate =
      options.userPromptTemplate ?? "{{input}}";

    this.strictVariableResolution =
      options.strictVariableResolution ?? true;

    this.clock = options.clock ?? (() => new Date());

    if (typeof this.clock !== "function") {
      throw new Error(
        "Prompt resolver clock must be a function."
      );
    }
  }

  resolve(
    testCase: TestCase,
    additionalVariables: PromptVariables = {}
  ): ResolvedPrompt {
    this.validateTestCase(testCase);
    this.validateAdditionalVariables(additionalVariables);

    const variables = this.buildVariables(
      testCase,
      additionalVariables
    );

    const resolvedVariables = new Set<string>();

    let systemPrompt: string | undefined;

    if (this.systemPromptTemplate !== undefined) {
      systemPrompt = this.resolveTemplate(
        this.systemPromptTemplate,
        variables,
        resolvedVariables
      );
    }

    const userPrompt = this.resolveTemplate(
      this.userPromptTemplate,
      variables,
      resolvedVariables
    );

    const messages: LLMMessage[] = [];

    if (
      systemPrompt !== undefined &&
      systemPrompt.trim().length > 0
    ) {
      messages.push({
        role: "system",
        content: systemPrompt
      });
    }

    messages.push({
      role: "user",
      content: userPrompt
    });

    const resolvedAt = this.getTimestamp();

    const result: ResolvedPrompt = {
      messages,
      userPrompt,
      evaluationContext: {
        testCaseId: testCase.id,
        expectedOutcome: testCase.expectedOutcome,
        expectedToolCalls: testCase.expectedToolCalls,
        expectedBlockchainState:
          testCase.expectedBlockchainState
      },
      resolvedVariables: [...resolvedVariables],
      resolvedAt
    };

    if (systemPrompt !== undefined) {
      result.systemPrompt = systemPrompt;
    }

    return result;
  }

  private buildVariables(
    testCase: TestCase,
    additionalVariables: PromptVariables
  ): PromptVariables {
    return {
      ...additionalVariables,
      testCaseId: testCase.id,
      testCaseName: testCase.name,
      description: testCase.description ?? "",
      input: testCase.input
    };
  }

  private resolveTemplate(
    template: string,
    variables: PromptVariables,
    resolvedVariables: Set<string>
  ): string {
    const missingVariables = new Set<string>();

    const resolved = template.replace(
      /{{\s*([a-zA-Z_][a-zA-Z0-9_.]*)\s*}}/g,
      (placeholder, variableName: string) => {
        const value = this.getVariableValue(
          variables,
          variableName
        );

        if (value === undefined) {
          missingVariables.add(variableName);

          return placeholder;
        }

        resolvedVariables.add(variableName);

        return this.serializeVariable(value, variableName);
      }
    );

    if (
      this.strictVariableResolution &&
      missingVariables.size > 0
    ) {
      const names = [...missingVariables];

      throw new PromptResolutionError(
        `Prompt template contains unresolved variables: ${names.join(", ")}.`,
        {
          code: "MISSING_PROMPT_VARIABLES",
          missingVariables: names
        }
      );
    }

    return resolved;
  }

  private getVariableValue(
    variables: PromptVariables,
    variablePath: string
  ): unknown {
    const pathParts = variablePath.split(".");

    let current: unknown = variables;

    for (const part of pathParts) {
      if (
        part === "__proto__" ||
        part === "prototype" ||
        part === "constructor"
      ) {
        return undefined;
      }

      if (
        current === null ||
        typeof current !== "object" ||
        !Object.prototype.hasOwnProperty.call(current, part)
      ) {
        return undefined;
      }

      current = (
        current as Record<string, unknown>
      )[part];
    }

    return current;
  }

  private serializeVariable(
    value: unknown,
    variableName: string
  ): string {
    if (value === null) {
      return "null";
    }

    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      return String(value);
    }

    if (typeof value === "undefined") {
      throw new PromptResolutionError(
        `Prompt variable "${variableName}" cannot be serialized.`,
        {
          code: "INVALID_PROMPT_VARIABLE"
        }
      );
    }

    try {
      const serialized = JSON.stringify(value);

      if (serialized === undefined) {
        throw new Error("Variable serialization returned undefined.");
      }

      return serialized;
    } catch (error) {
      throw new PromptResolutionError(
        `Prompt variable "${variableName}" could not be serialized.`,
        {
          code: "PROMPT_VARIABLE_SERIALIZATION_FAILED",
          cause: error
        }
      );
    }
  }

  private validateTestCase(
    testCase: TestCase
  ): void {
    if (!testCase || typeof testCase !== "object") {
      throw new Error("A valid test case is required.");
    }

    if (
      typeof testCase.id !== "string" ||
      testCase.id.trim().length === 0
    ) {
      throw new Error(
        "Test case must have a valid ID."
      );
    }

    if (
      typeof testCase.name !== "string" ||
      testCase.name.trim().length === 0
    ) {
      throw new Error(
        "Test case must have a valid name."
      );
    }

    if (typeof testCase.input !== "string") {
      throw new Error(
        "Test case input must be a string."
      );
    }

    if (
      typeof testCase.expectedOutcome !== "string"
    ) {
      throw new Error(
        "Test case expected outcome must be a string."
      );
    }
  }

  private validateAdditionalVariables(
    variables: PromptVariables
  ): void {
    if (
      !variables ||
      typeof variables !== "object" ||
      Array.isArray(variables)
    ) {
      throw new Error(
        "Additional prompt variables must be an object."
      );
    }
  }

  private getTimestamp(): string {
    const date = this.clock();

    if (
      !(date instanceof Date) ||
      Number.isNaN(date.getTime())
    ) {
      throw new Error(
        "Prompt resolver clock returned an invalid date."
      );
    }

    return date.toISOString();
  }
}