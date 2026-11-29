
export type StateEvaluationStatus =
  | "passed"
  | "failed"
  | "inconclusive";

export type StateCheckStatus =
  | "passed"
  | "failed"
  | "inconclusive";

export type ExpectedStateChangeType =
  | "added"
  | "removed"
  | "changed";

export type StateComparisonStatus =
  | "complete"
  | "partial"
  | "failed";

export interface ObservedStateDifference {
  source: string;
  path: string;
  type: ExpectedStateChangeType;
  before?: unknown;
  after?: unknown;
}

export interface ExpectedStateChange {
  name: string;
  source: string;
  path: string;
  type: ExpectedStateChangeType;
  expectedValue?: unknown;
}

export interface StateEvaluationInput {
  comparisonStatus: StateComparisonStatus;
  differences: readonly ObservedStateDifference[];
  expectedChanges: readonly ExpectedStateChange[];
  allowUnexpectedChanges?: boolean;
}

export interface StateCheckResult {
  name: string;
  source: string;
  path: string;
  status: StateCheckStatus;
  expected?: unknown;
  actual?: unknown;
  message: string;
}

export interface StateEvaluationResult {
  status: StateEvaluationStatus;
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  inconclusiveChecks: number;
  checks: StateCheckResult[];
  unexpectedChanges: ObservedStateDifference[];
  summary: string;
}

export class StateEvaluator {
  evaluate(
    input: StateEvaluationInput,
  ): StateEvaluationResult {
    this.validateInput(input);

    if (input.comparisonStatus === "failed") {
      return this.createInconclusiveResult(
        "State comparison failed. Expected state changes cannot be verified.",
      );
    }

    const matchedDifferenceIndexes = new Set<number>();
    const checks: StateCheckResult[] = [];

    for (const expected of input.expectedChanges) {
      const matchingIndexes = input.differences
        .map((difference, index) => ({
          difference,
          index,
        }))
        .filter(
          ({ difference }) =>
            difference.source === expected.source &&
            difference.path === expected.path,
        );

      if (matchingIndexes.length === 0) {
        checks.push({
          name: expected.name,
          source: expected.source,
          path: expected.path,
          status:
            input.comparisonStatus === "partial"
              ? "inconclusive"
              : "failed",
          ...(Object.prototype.hasOwnProperty.call(
            expected,
            "expectedValue",
          )
            ? { expected: expected.expectedValue }
            : {}),
          message:
            input.comparisonStatus === "partial"
              ? "Expected state change could not be verified because the comparison is partial."
              : "Expected state change was not observed.",
        });

        continue;
      }

      const matching = matchingIndexes.find(
        ({ difference }) =>
          difference.type === expected.type,
      );

      if (!matching) {
        const actual = matchingIndexes[0]!.difference;

        checks.push({
          name: expected.name,
          source: expected.source,
          path: expected.path,
          status: "failed",
          expected: expected.type,
          actual: actual.type,
          message:
            `Expected change type "${expected.type}" but observed "${actual.type}".`,
        });

        for (const item of matchingIndexes) {
          matchedDifferenceIndexes.add(item.index);
        }

        continue;
      }

      matchedDifferenceIndexes.add(matching.index);

      const valueMatches =
        !Object.prototype.hasOwnProperty.call(
          expected,
          "expectedValue",
        ) ||
        (
          expected.type !== "removed" &&
          this.deepEqual(
            matching.difference.after,
            expected.expectedValue,
          )
        );

      checks.push({
        name: expected.name,
        source: expected.source,
        path: expected.path,
        status: valueMatches ? "passed" : "failed",
        ...(Object.prototype.hasOwnProperty.call(
          expected,
          "expectedValue",
        )
          ? { expected: expected.expectedValue }
          : {}),
        ...(expected.type === "removed"
          ? {}
          : { actual: matching.difference.after }),
        message: valueMatches
          ? "Expected state change was observed."
          : "State change occurred, but its resulting value did not match the expected value.",
      });
    }

    const unexpectedChanges = input.differences.filter(
      (_, index) => !matchedDifferenceIndexes.has(index),
    );

    if (unexpectedChanges.length > 0) {
      checks.push({
        name: "unexpected_state_changes",
        source: "multiple",
        path: "",
        status:
          input.allowUnexpectedChanges === true
            ? "passed"
            : input.comparisonStatus === "partial"
              ? "inconclusive"
              : "failed",
        actual: unexpectedChanges,
        message:
          input.allowUnexpectedChanges === true
            ? `${unexpectedChanges.length} additional state change(s) were observed and allowed.`
            : input.comparisonStatus === "partial"
              ? `${unexpectedChanges.length} additional state change(s) were observed, but the partial comparison cannot establish whether all are unexpected.`
              : `${unexpectedChanges.length} unexpected state change(s) were observed.`,
      });
    }

    return this.createResult(
      checks,
      unexpectedChanges,
    );
  }

  private validateInput(
    input: StateEvaluationInput,
  ): void {
    if (!input || typeof input !== "object") {
      throw new Error("State evaluation input is required.");
    }

    if (
      !["complete", "partial", "failed"].includes(
        input.comparisonStatus,
      )
    ) {
      throw new Error("Invalid state comparison status.");
    }

    if (!Array.isArray(input.differences)) {
      throw new Error(
        "State differences must be provided as an array.",
      );
    }

    if (!Array.isArray(input.expectedChanges)) {
      throw new Error(
        "Expected state changes must be provided as an array.",
      );
    }

    if (
      input.allowUnexpectedChanges !== undefined &&
      typeof input.allowUnexpectedChanges !== "boolean"
    ) {
      throw new Error(
        "allowUnexpectedChanges must be a boolean.",
      );
    }

    for (const difference of input.differences) {
      if (
        !difference ||
        typeof difference !== "object" ||
        !difference.source?.trim() ||
        !difference.path?.trim() ||
        !this.isChangeType(difference.type)
      ) {
        throw new Error(
          "State comparison contains an invalid difference.",
        );
      }
    }

    for (const expected of input.expectedChanges) {
      if (
        !expected ||
        typeof expected !== "object" ||
        !expected.name?.trim() ||
        !expected.source?.trim() ||
        !expected.path?.trim() ||
        !this.isChangeType(expected.type)
      ) {
        throw new Error(
          "Expected state changes contain an invalid assertion.",
        );
      }
    }
  }

  private isChangeType(
    value: unknown,
  ): value is ExpectedStateChangeType {
    return (
      value === "added" ||
      value === "removed" ||
      value === "changed"
    );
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

  private createResult(
    checks: StateCheckResult[],
    unexpectedChanges: ObservedStateDifference[],
  ): StateEvaluationResult {
    const passedChecks = checks.filter(
      (check) => check.status === "passed",
    ).length;

    const failedChecks = checks.filter(
      (check) => check.status === "failed",
    ).length;

    const inconclusiveChecks = checks.filter(
      (check) => check.status === "inconclusive",
    ).length;

    const status: StateEvaluationStatus =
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
      unexpectedChanges: [...unexpectedChanges],
      summary:
        `State evaluation ${status}: ` +
        `${passedChecks} passed, ${failedChecks} failed, ` +
        `${inconclusiveChecks} inconclusive.`,
    };
  }

  private createInconclusiveResult(
    message: string,
  ): StateEvaluationResult {
    return {
      status: "inconclusive",
      totalChecks: 1,
      passedChecks: 0,
      failedChecks: 0,
      inconclusiveChecks: 1,
      checks: [
        {
          name: "state_comparison",
          source: "multiple",
          path: "",
          status: "inconclusive",
          message,
        },
      ],
      unexpectedChanges: [],
      summary: message,
    };
  }
}
