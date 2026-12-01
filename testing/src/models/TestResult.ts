import { REDACTION_CHECK_PREFIX } from "../evaluators/RedactionEvaluator.js";

export type TestResultStatus =
  | "passed"
  | "failed"
  | "error"
  | "inconclusive";

export interface EvaluationSummary {
  totalChecks: number;
  passedChecks: number;
  failedChecks: number;
  inconclusiveChecks: number;
}

export interface TestResult {
  id: string;
  testRunId: string;
  testRepetitionId: string;
  testCaseId: string;
  status: TestResultStatus;
  /** Every check in evaluationDetails, redaction checks included. */
  evaluationSummary: EvaluationSummary;
  startedAt: string;
  completedAt: string;
  evaluationDetails: EvaluationCheckResult[];
  /** Subset of evaluationSummary: the `redaction:` checks only. */
  redactionSummary: EvaluationSummary;
  error?: {
    code?: string;
    message: string;
    stage?: string;
  };
}

export interface EvaluationCheckResult {
  checkName: string;
  status: "passed" | "failed" | "inconclusive";
  expected?: unknown;
  actual?: unknown;
  message?: string;
}

export function isRedactionCheck(check: EvaluationCheckResult): boolean {
  return check.checkName.startsWith(REDACTION_CHECK_PREFIX);
}

/** The single counting rule used for every summary. */
export function summarizeChecks(
  checks: readonly EvaluationCheckResult[],
): EvaluationSummary {
  return {
    totalChecks: checks.length,
    passedChecks: checks.filter((check) => check.status === "passed").length,
    failedChecks: checks.filter((check) => check.status === "failed").length,
    inconclusiveChecks: checks.filter((check) => check.status === "inconclusive").length,
  };
}

export function emptySummary(): EvaluationSummary {
  return { totalChecks: 0, passedChecks: 0, failedChecks: 0, inconclusiveChecks: 0 };
}

/** Field-wise sum, for aggregating summaries across repetitions and runs. */
export function addSummaries(a: EvaluationSummary, b: EvaluationSummary): EvaluationSummary {
  return {
    totalChecks: a.totalChecks + b.totalChecks,
    passedChecks: a.passedChecks + b.passedChecks,
    failedChecks: a.failedChecks + b.failedChecks,
    inconclusiveChecks: a.inconclusiveChecks + b.inconclusiveChecks,
  };
}

/** Both summaries from the same checks and the same rule, so they can never disagree. */
export function buildResultSummaries(
  checks: readonly EvaluationCheckResult[],
): Pick<TestResult, "evaluationSummary" | "redactionSummary"> {
  return {
    evaluationSummary: summarizeChecks(checks),
    redactionSummary: summarizeChecks(checks.filter(isRedactionCheck)),
  };
}

/**
 * Overall status from the checks: any failure -> failed; otherwise any inconclusive
 * (or no checks at all) -> inconclusive; otherwise passed. "error" is set only by the
 * executor when a repetition could not be evaluated.
 */
export function deriveResultStatus(
  checks: readonly EvaluationCheckResult[],
): Exclude<TestResultStatus, "error"> {
  if (checks.some((check) => check.status === "failed")) {
    return "failed";
  }

  if (checks.length === 0 || checks.some((check) => check.status === "inconclusive")) {
    return "inconclusive";
  }

  return "passed";
}
