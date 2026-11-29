export type TestResultStatus =
  | "passed"
  | "failed"
  | "error"
  | "inconclusive";

export interface TestResult {
  id: string;
  testRunId: string;
  testRepetitionId: string;
  testCaseId: string;
  status: TestResultStatus;
  evaluationSummary: {
    totalChecks: number;
    passedChecks: number;
    failedChecks: number;
    inconclusiveChecks: number;
  };
  startedAt: string;
  completedAt: string;
  evaluationDetails: EvaluationCheckResult[];
  redactionSummary?: {
    totalChecks: number;
    passedChecks: number;
    failedChecks: number;
    inconclusiveChecks: number;
  };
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