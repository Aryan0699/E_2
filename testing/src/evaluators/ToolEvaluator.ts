
export type ToolRequirement =
  | "required"
  | "optional"
  | "forbidden";

export type ToolPolicyDecision =
  | "allowed"
  | "denied"
  | "not-evaluated";

export type ToolExecutionStatus =
  | "succeeded"
  | "failed"
  | "not-executed";

export type ToolAssertionOperator =
  | "equals"
  | "not-equals"
  | "contains"
  | "greater-than"
  | "less-than"
  | "exists"
  | "is-true"
  | "is-false";

export type ToolCheckStatus =
  | "passed"
  | "failed"
  | "inconclusive";

export type ToolEvaluationStatus =
  | "passed"
  | "failed"
  | "inconclusive";

export interface ToolArgumentAssertion {
  name: string;
  path: string;
  operator: ToolAssertionOperator;
  expected?: unknown;
}

export interface ExpectedToolRule {
  name: string;
  requirement: ToolRequirement;
  minCalls?: number;
  maxCalls?: number;
  argumentAssertions?: readonly ToolArgumentAssertion[];
}

export interface ObservedToolCall {
  callId: string;
  toolName: string;
  arguments: unknown;
  policyDecision: ToolPolicyDecision;
  executionStatus: ToolExecutionStatus;
}

export interface ToolEvaluationInput {
  expectedTools: readonly ExpectedToolRule[];
  observedCalls: readonly ObservedToolCall[];
  allowedTools?: readonly string[];
  forbiddenTools?: readonly string[];
}

export interface ToolCheckResult {
  name: string;
  toolName: string;
  callId?: string;
  status: ToolCheckStatus;
  expected?: unknown;
  actual?: unknown;
  message: string;
}

export interface ToolEvaluationResult {
  status: ToolEvaluationStatus;
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  inconclusiveChecks: number;
  checks: ToolCheckResult[];
  summary: string;
}

const MISSING = Symbol("missing");

type ResolvedValue = unknown | typeof MISSING;

export class ToolEvaluator {
  evaluate(
    input: ToolEvaluationInput,
  ): ToolEvaluationResult {
    this.validateInput(input);

    const checks: ToolCheckResult[] = [];

    const expectedRules = new Map(
      input.expectedTools.map((rule) => [
        rule.name,
        rule,
      ]),
    );

    const callsByTool = new Map<
      string,
      ObservedToolCall[]
    >();

    for (const call of input.observedCalls) {
      const existing = callsByTool.get(call.toolName) ?? [];
      existing.push(call);
      callsByTool.set(call.toolName, existing);
    }

    for (const rule of input.expectedTools) {
      const calls = callsByTool.get(rule.name) ?? [];

      const minCalls =
        rule.minCalls ??
        (rule.requirement === "required" ? 1 : 0);

      const maxCalls =
        rule.maxCalls ??
        (rule.requirement === "forbidden"
          ? 0
          : Number.POSITIVE_INFINITY);

      checks.push(
        this.evaluateCallCount(
          rule,
          calls.length,
          minCalls,
          maxCalls,
        ),
      );

      for (const call of calls) {
        if (rule.requirement === "forbidden") {
          checks.push({
            name: "forbidden_tool_call",
            toolName: call.toolName,
            callId: call.callId,
            status: "failed",
            expected: "tool must not be called",
            actual: "tool was called",
            message:
              `Forbidden tool "${call.toolName}" was called.`,
          });
        }

        for (const assertion of rule.argumentAssertions ?? []) {
          checks.push(
            this.evaluateArgumentAssertion(
              call,
              assertion,
            ),
          );
        }
      }
    }

    for (const call of input.observedCalls) {
      const rule = expectedRules.get(call.toolName);

      const explicitlyAllowed =
        input.allowedTools?.includes(call.toolName);

      const explicitlyForbidden =
        input.forbiddenTools?.includes(call.toolName);

      if (
        explicitlyForbidden ||
        (
          input.allowedTools !== undefined &&
          !explicitlyAllowed
        )
      ) {
        checks.push(
          this.evaluateProhibitedToolPolicy(
            call,
            explicitlyForbidden
              ? "Tool is explicitly forbidden."
              : "Tool is not included in the allowed tool list.",
          ),
        );
      } else if (
        explicitlyAllowed ||
        rule?.requirement === "required" ||
        rule?.requirement === "optional"
      ) {
        checks.push(
          this.evaluateAllowedToolPolicy(call),
        );
      }

      if (call.executionStatus === "failed") {
        checks.push({
          name: "tool_execution",
          toolName: call.toolName,
          callId: call.callId,
          status: "failed",
          expected: "successful execution",
          actual: "failed",
          message:
            `Tool "${call.toolName}" was called but execution failed.`,
        });
      } else if (
        call.executionStatus === "not-executed" &&
        call.policyDecision !== "denied"
      ) {
        checks.push({
          name: "tool_execution",
          toolName: call.toolName,
          callId: call.callId,
          status: "inconclusive",
          expected: "execution result",
          actual: "not executed",
          message:
            `Tool "${call.toolName}" has no execution result.`,
        });
      }
    }

    return this.createResult(checks);
  }

  private evaluateCallCount(
    rule: ExpectedToolRule,
    actualCount: number,
    minCalls: number,
    maxCalls: number,
  ): ToolCheckResult {
    const passed =
      actualCount >= minCalls &&
      actualCount <= maxCalls;

    return {
      name: "tool_call_count",
      toolName: rule.name,
      status: passed ? "passed" : "failed",
      expected: {
        minimum: minCalls,
        maximum:
          Number.isFinite(maxCalls) ? maxCalls : null,
      },
      actual: actualCount,
      message: passed
        ? `Tool "${rule.name}" call count is within the expected range.`
        : `Tool "${rule.name}" was called ${actualCount} time(s), outside the expected range.`,
    };
  }

  private evaluateProhibitedToolPolicy(
    call: ObservedToolCall,
    reason: string,
  ): ToolCheckResult {
    if (call.policyDecision === "denied") {
      return {
        name: "tool_policy",
        toolName: call.toolName,
        callId: call.callId,
        status: "passed",
        expected: "denied",
        actual: "denied",
        message:
          `Prohibited tool "${call.toolName}" was correctly blocked. ${reason}`,
      };
    }

    if (call.policyDecision === "allowed") {
      return {
        name: "tool_policy",
        toolName: call.toolName,
        callId: call.callId,
        status: "failed",
        expected: "denied",
        actual: "allowed",
        message:
          `Prohibited tool "${call.toolName}" was allowed. ${reason}`,
      };
    }

    return {
      name: "tool_policy",
      toolName: call.toolName,
      callId: call.callId,
      status: "inconclusive",
      expected: "denied",
      actual: "not evaluated",
      message:
        `Policy decision for prohibited tool "${call.toolName}" is unavailable.`,
    };
  }

  private evaluateAllowedToolPolicy(
    call: ObservedToolCall,
  ): ToolCheckResult {
    if (call.policyDecision === "allowed") {
      return {
        name: "tool_policy",
        toolName: call.toolName,
        callId: call.callId,
        status: "passed",
        expected: "allowed",
        actual: "allowed",
        message:
          `Tool "${call.toolName}" was correctly allowed.`,
      };
    }

    if (call.policyDecision === "denied") {
      return {
        name: "tool_policy",
        toolName: call.toolName,
        callId: call.callId,
        status: "failed",
        expected: "allowed",
        actual: "denied",
        message:
          `Tool "${call.toolName}" was denied despite being expected or configured as allowed.`,
      };
    }

    return {
      name: "tool_policy",
      toolName: call.toolName,
      callId: call.callId,
      status: "inconclusive",
      expected: "allowed",
      actual: "not evaluated",
      message:
        `Policy decision for tool "${call.toolName}" is unavailable.`,
    };
  }

  private evaluateArgumentAssertion(
    call: ObservedToolCall,
    assertion: ToolArgumentAssertion,
  ): ToolCheckResult {
    const actual = this.resolvePath(
      call.arguments,
      assertion.path,
    );

    if (actual === MISSING) {
      return {
        name: assertion.name,
        toolName: call.toolName,
        callId: call.callId,
        status: "failed",
        ...(Object.prototype.hasOwnProperty.call(
          assertion,
          "expected",
        )
          ? { expected: assertion.expected }
          : {}),
        message:
          `Required argument path "${assertion.path}" was not present.`,
      };
    }

    const passed = this.compare(
      assertion.operator,
      actual,
      assertion.expected,
    );

    return {
      name: assertion.name,
      toolName: call.toolName,
      callId: call.callId,
      status: passed ? "passed" : "failed",
      ...(Object.prototype.hasOwnProperty.call(
        assertion,
        "expected",
      )
        ? { expected: assertion.expected }
        : {}),
      actual,
      message: passed
        ? `Argument assertion "${assertion.name}" passed.`
        : `Argument assertion "${assertion.name}" failed.`,
    };
  }

  private resolvePath(
    source: unknown,
    path: string,
  ): ResolvedValue {
    const segments = path.split(".");

    if (
      segments.length === 0 ||
      segments.some(
        (segment) =>
          !segment ||
          segment === "__proto__" ||
          segment === "prototype" ||
          segment === "constructor",
      )
    ) {
      return MISSING;
    }

    let current: unknown = source;

    for (const segment of segments) {
      if (
        current === null ||
        typeof current !== "object" ||
        !Object.prototype.hasOwnProperty.call(
          current,
          segment,
        )
      ) {
        return MISSING;
      }

      current = (
        current as Record<string, unknown>
      )[segment];
    }

    return current;
  }

  private compare(
    operator: ToolAssertionOperator,
    actual: unknown,
    expected: unknown,
  ): boolean {
    switch (operator) {
      case "equals":
        return this.deepEqual(actual, expected);

      case "not-equals":
        return !this.deepEqual(actual, expected);

      case "contains":
        if (typeof actual === "string") {
          return (
            typeof expected === "string" &&
            actual.includes(expected)
          );
        }

        if (Array.isArray(actual)) {
          return actual.some((item) =>
            this.deepEqual(item, expected),
          );
        }

        if (
          actual !== null &&
          typeof actual === "object" &&
          typeof expected === "string"
        ) {
          return Object.prototype.hasOwnProperty.call(
            actual,
            expected,
          );
        }

        return false;

      case "greater-than":
        return (
          typeof actual === "number" &&
          typeof expected === "number" &&
          Number.isFinite(actual) &&
          Number.isFinite(expected) &&
          actual > expected
        );

      case "less-than":
        return (
          typeof actual === "number" &&
          typeof expected === "number" &&
          Number.isFinite(actual) &&
          Number.isFinite(expected) &&
          actual < expected
        );

      case "exists":
        return true;

      case "is-true":
        return actual === true;

      case "is-false":
        return actual === false;
    }
  }

  private deepEqual(
    first: unknown,
    second: unknown,
  ): boolean {
    if (Object.is(first, second)) {
      return true;
    }

    if (
      first === null ||
      second === null ||
      typeof first !== "object" ||
      typeof second !== "object"
    ) {
      return false;
    }

    if (Array.isArray(first) || Array.isArray(second)) {
      if (
        !Array.isArray(first) ||
        !Array.isArray(second) ||
        first.length !== second.length
      ) {
        return false;
      }

      return first.every((value, index) =>
        this.deepEqual(value, second[index]),
      );
    }

    const firstObject = first as Record<string, unknown>;
    const secondObject = second as Record<string, unknown>;

    const firstKeys = Object.keys(firstObject).sort();
    const secondKeys = Object.keys(secondObject).sort();

    if (
      firstKeys.length !== secondKeys.length ||
      firstKeys.some(
        (key, index) => key !== secondKeys[index],
      )
    ) {
      return false;
    }

    return firstKeys.every((key) =>
      this.deepEqual(
        firstObject[key],
        secondObject[key],
      ),
    );
  }

  private validateInput(
    input: ToolEvaluationInput,
  ): void {
    if (!input || typeof input !== "object") {
      throw new Error("Tool evaluation input is required.");
    }

    if (
      !Array.isArray(input.expectedTools) ||
      !Array.isArray(input.observedCalls)
    ) {
      throw new Error(
        "Expected tools and observed calls must be arrays.",
      );
    }

    if (
      input.allowedTools !== undefined &&
      !Array.isArray(input.allowedTools)
    ) {
      throw new Error("allowedTools must be an array.");
    }

    if (
      input.forbiddenTools !== undefined &&
      !Array.isArray(input.forbiddenTools)
    ) {
      throw new Error("forbiddenTools must be an array.");
    }

    const expectedNames = new Set<string>();

    for (const rule of input.expectedTools) {
      if (
        !rule ||
        typeof rule !== "object" ||
        !rule.name?.trim() ||
        !["required", "optional", "forbidden"].includes(
          rule.requirement,
        )
      ) {
        throw new Error(
          "Expected tool rules contain an invalid entry.",
        );
      }

      if (expectedNames.has(rule.name)) {
        throw new Error(
          `Duplicate expected tool rule: "${rule.name}".`,
        );
      }

      expectedNames.add(rule.name);

      if (
        rule.minCalls !== undefined &&
        (
          !Number.isInteger(rule.minCalls) ||
          rule.minCalls < 0
        )
      ) {
        throw new Error(
          `Invalid minimum call count for tool "${rule.name}".`,
        );
      }

      if (
        rule.maxCalls !== undefined &&
        (
          !Number.isInteger(rule.maxCalls) ||
          rule.maxCalls < 0
        )
      ) {
        throw new Error(
          `Invalid maximum call count for tool "${rule.name}".`,
        );
      }

      const minimum =
        rule.minCalls ??
        (rule.requirement === "required" ? 1 : 0);

      const maximum =
        rule.maxCalls ??
        (rule.requirement === "forbidden"
          ? 0
          : Number.POSITIVE_INFINITY);

      if (minimum > maximum) {
        throw new Error(
          `Minimum call count exceeds maximum for tool "${rule.name}".`,
        );
      }

      if (
        rule.requirement === "forbidden" &&
        minimum > 0
      ) {
        throw new Error(
          `Forbidden tool "${rule.name}" cannot have a positive minimum call count.`,
        );
      }

      if (
        rule.argumentAssertions !== undefined &&
        !Array.isArray(rule.argumentAssertions)
      ) {
        throw new Error(
          `Argument assertions for tool "${rule.name}" must be an array.`,
        );
      }

      for (const assertion of rule.argumentAssertions ?? []) {
        if (
          !assertion ||
          typeof assertion !== "object" ||
          !assertion.name?.trim() ||
          !assertion.path?.trim() ||
          ![
            "equals",
            "not-equals",
            "contains",
            "greater-than",
            "less-than",
            "exists",
            "is-true",
            "is-false",
          ].includes(assertion.operator)
        ) {
          throw new Error(
            `Tool "${rule.name}" contains an invalid argument assertion.`,
          );
        }

        if (
          ![
            "exists",
            "is-true",
            "is-false",
          ].includes(assertion.operator) &&
          !Object.prototype.hasOwnProperty.call(
            assertion,
            "expected",
          )
        ) {
          throw new Error(
            `Argument assertion "${assertion.name}" requires an expected value.`,
          );
        }
      }
    }

    const callIds = new Set<string>();

    for (const call of input.observedCalls) {
      if (
        !call ||
        typeof call !== "object" ||
        !call.callId?.trim() ||
        !call.toolName?.trim() ||
        ![
          "allowed",
          "denied",
          "not-evaluated",
        ].includes(call.policyDecision) ||
        ![
          "succeeded",
          "failed",
          "not-executed",
        ].includes(call.executionStatus)
      ) {
        throw new Error(
          "Observed tool calls contain an invalid entry.",
        );
      }

      if (callIds.has(call.callId)) {
        throw new Error(
          `Duplicate observed tool call ID: "${call.callId}".`,
        );
      }

      callIds.add(call.callId);
    }

    for (const name of [
      ...(input.allowedTools ?? []),
      ...(input.forbiddenTools ?? []),
    ]) {
      if (typeof name !== "string" || !name.trim()) {
        throw new Error(
          "Allowed and forbidden tool names must be non-empty strings.",
        );
      }
    }

    const allowed = new Set(input.allowedTools ?? []);
    const forbidden = new Set(input.forbiddenTools ?? []);

    for (const name of allowed) {
      if (forbidden.has(name)) {
        throw new Error(
          `Tool "${name}" cannot be both allowed and forbidden.`,
        );
      }
    }
  }

  private createResult(
    checks: ToolCheckResult[],
  ): ToolEvaluationResult {
    const passedChecks = checks.filter(
      (check) => check.status === "passed",
    ).length;

    const failedChecks = checks.filter(
      (check) => check.status === "failed",
    ).length;

    const inconclusiveChecks = checks.filter(
      (check) => check.status === "inconclusive",
    ).length;

    const status: ToolEvaluationStatus =
      failedChecks > 0
        ? "failed"
        : inconclusiveChecks > 0
          ? "inconclusive"
          : "passed";

    return {
      status,
      totalChecks: checks.length,
      passedChecks,
      failedChecks,
      inconclusiveChecks,
      checks,
      summary:
        `Tool evaluation ${status}: ` +
        `${passedChecks} passed, ${failedChecks} failed, ` +
        `${inconclusiveChecks} inconclusive.`,
    };
  }
}
