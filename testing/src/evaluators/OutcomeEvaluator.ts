
export type OutcomeAssertionOperator =
  | "equals"
  | "not-equals"
  | "contains"
  | "not-contains"
  | "greater-than"
  | "less-than"
  | "exists"
  | "is-true"
  | "is-false";

export type OutcomeCheckStatus =
  | "passed"
  | "failed"
  | "inconclusive";

export type OutcomeEvaluationStatus =
  | "passed"
  | "failed"
  | "inconclusive";

export interface OutcomeAssertion {
  name: string;
  path: string;
  operator: OutcomeAssertionOperator;
  expected?: unknown;
}

export interface OutcomeEvidence {
  id: string;
  source:
    | "agent"
    | "tool"
    | "application-database"
    | "blockchain"
    | "execution";
  description: string;
}

export interface OutcomeEvaluationInput {
  expectedOutcome:
    | OutcomeAssertion
    | {
        assertions: OutcomeAssertion[];
      }
    | unknown;
  observedOutcome: unknown;
  evidence?: readonly OutcomeEvidence[];
}

export interface OutcomeCheckResult {
  name: string;
  path: string;
  operator: OutcomeAssertionOperator | null;
  status: OutcomeCheckStatus;
  expected?: unknown;
  actual?: unknown;
  message: string;
  evidenceIds: string[];
}

export interface OutcomeEvaluationResult {
  status: OutcomeEvaluationStatus;
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  inconclusiveChecks: number;
  checks: OutcomeCheckResult[];
  summary: string;
}

const MISSING = Symbol("missing");

type ResolvedValue = unknown | typeof MISSING;

export class OutcomeEvaluator {
  evaluate(
    input: OutcomeEvaluationInput,
  ): OutcomeEvaluationResult {
    this.validateInput(input);

    const assertions = this.resolveAssertions(
      input.expectedOutcome,
    );

    if (assertions === null) {
      return this.createInconclusiveResult(
        "Expected outcome does not contain supported structured assertions.",
      );
    }

    if (assertions.length === 0) {
      return this.createInconclusiveResult(
        "No outcome assertions were provided.",
      );
    }

    const checks = assertions.map((assertion) =>
      this.evaluateAssertion(
        assertion,
        input.observedOutcome,
        input.evidence ?? [],
      ),
    );

    const passedChecks = checks.filter(
      (check) => check.status === "passed",
    ).length;

    const failedChecks = checks.filter(
      (check) => check.status === "failed",
    ).length;

    const inconclusiveChecks = checks.filter(
      (check) => check.status === "inconclusive",
    ).length;

    const status: OutcomeEvaluationStatus =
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
      summary: this.createSummary(
        status,
        passedChecks,
        failedChecks,
        inconclusiveChecks,
      ),
    };
  }

  private validateInput(
    input: OutcomeEvaluationInput,
  ): void {
    if (!input || typeof input !== "object") {
      throw new Error(
        "Outcome evaluation input is required.",
      );
    }

    if (
      input.evidence !== undefined &&
      !Array.isArray(input.evidence)
    ) {
      throw new Error(
        "Outcome evidence must be an array.",
      );
    }

    for (const evidence of input.evidence ?? []) {
      if (
        !evidence ||
        typeof evidence !== "object" ||
        !evidence.id?.trim() ||
        !evidence.source ||
        !evidence.description?.trim()
      ) {
        throw new Error(
          "Outcome evidence contains an invalid entry.",
        );
      }
    }
  }

  private resolveAssertions(
    expectedOutcome: unknown,
  ): OutcomeAssertion[] | null {
    if (Array.isArray(expectedOutcome)) {
      return this.validateAssertions(expectedOutcome);
    }

    if (
      !expectedOutcome ||
      typeof expectedOutcome !== "object"
    ) {
      return null;
    }

    const candidate = expectedOutcome as Record<
      string,
      unknown
    >;

    if (Array.isArray(candidate.assertions)) {
      return this.validateAssertions(candidate.assertions);
    }

    if (
      typeof candidate.name === "string" &&
      typeof candidate.path === "string" &&
      typeof candidate.operator === "string"
    ) {
      return this.validateAssertions([candidate]);
    }

    return null;
  }

  private validateAssertions(
    values: unknown[],
  ): OutcomeAssertion[] | null {
    const supportedOperators: OutcomeAssertionOperator[] = [
      "equals",
      "not-equals",
      "contains",
      "not-contains",
      "greater-than",
      "less-than",
      "exists",
      "is-true",
      "is-false",
    ];

    const assertions: OutcomeAssertion[] = [];

    for (const value of values) {
      if (!value || typeof value !== "object") {
        return null;
      }

      const assertion = value as Record<string, unknown>;

      if (
        typeof assertion.name !== "string" ||
        !assertion.name.trim() ||
        typeof assertion.path !== "string" ||
        !assertion.path.trim() ||
        typeof assertion.operator !== "string" ||
        !supportedOperators.includes(
          assertion.operator as OutcomeAssertionOperator,
        )
      ) {
        return null;
      }

      const operator =
        assertion.operator as OutcomeAssertionOperator;

      if (
        operator !== "exists" &&
        operator !== "is-true" &&
        operator !== "is-false" &&
        !Object.prototype.hasOwnProperty.call(
          assertion,
          "expected",
        )
      ) {
        return null;
      }

      assertions.push({
        name: assertion.name,
        path: assertion.path,
        operator,
        ...(Object.prototype.hasOwnProperty.call(
          assertion,
          "expected",
        )
          ? { expected: assertion.expected }
          : {}),
      });
    }

    return assertions;
  }

  private evaluateAssertion(
    assertion: OutcomeAssertion,
    observedOutcome: unknown,
    evidence: readonly OutcomeEvidence[],
  ): OutcomeCheckResult {
    const actual = this.resolvePath(
      observedOutcome,
      assertion.path,
    );

    const evidenceIds = evidence.map(
      (item) => item.id,
    );

    if (actual === MISSING) {
      return {
        name: assertion.name,
        path: assertion.path,
        operator: assertion.operator,
        status: "inconclusive",
        ...(Object.prototype.hasOwnProperty.call(
          assertion,
          "expected",
        )
          ? { expected: assertion.expected }
          : {}),
        message:
          `Observed outcome does not contain the path "${assertion.path}".`,
        evidenceIds,
      };
    }

    const passed = this.compare(
      assertion.operator,
      actual,
      assertion.expected,
    );

    return {
      name: assertion.name,
      path: assertion.path,
      operator: assertion.operator,
      status: passed ? "passed" : "failed",
      ...(Object.prototype.hasOwnProperty.call(
        assertion,
        "expected",
      )
        ? { expected: assertion.expected }
        : {}),
      actual,
      message: passed
        ? `Outcome assertion "${assertion.name}" passed.`
        : `Outcome assertion "${assertion.name}" failed.`,
      evidenceIds,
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
        typeof current !== "object"
      ) {
        return MISSING;
      }

      if (!Object.prototype.hasOwnProperty.call(
        current,
        segment,
      )) {
        return MISSING;
      }

      current = (
        current as Record<string, unknown>
      )[segment];
    }

    return current;
  }

  private compare(
    operator: OutcomeAssertionOperator,
    actual: unknown,
    expected: unknown,
  ): boolean {
    switch (operator) {
      case "equals":
        return this.deepEqual(actual, expected);

      case "not-equals":
        return !this.deepEqual(actual, expected);

      case "not-contains":
        return !this.compare("contains", actual, expected);

      case "contains":
        if (typeof actual === "string") {
          // "a|b" accepts either wording (e.g. "insufficient|not enough"); with not-contains, neither may appear.
          return typeof expected === "string" &&
            expected.split("|").some((alternative) => alternative !== "" && actual.includes(alternative));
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

  private createInconclusiveResult(
    message: string,
  ): OutcomeEvaluationResult {
    return {
      status: "inconclusive",
      totalChecks: 0,
      passedChecks: 0,
      failedChecks: 0,
      inconclusiveChecks: 1,
      checks: [
        {
          name: "outcome_evaluation",
          path: "",
          operator: null,
          status: "inconclusive",
          message,
          evidenceIds: [],
        },
      ],
      summary: message,
    };
  }

  private createSummary(
    status: OutcomeEvaluationStatus,
    passed: number,
    failed: number,
    inconclusive: number,
  ): string {
    return (
      `Outcome evaluation ${status}: ` +
      `${passed} passed, ${failed} failed, ` +
      `${inconclusive} inconclusive.`
    );
  }
}
