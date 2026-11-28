import type { TestCase } from "../models/TestCase.js";
import type { TestRun } from "../models/Testrun.js";
import type { TestRepetition } from "../models/TestRepetition.js";
import type { TestResult } from "../models/TestResult.js";
import { randomUUID } from "node:crypto";

export interface RepetitionExecutionHandler {
  execute(
    testCase: TestCase,
    testRun: TestRun,
    repetition: TestRepetition
  ): Promise<TestResult>;
}

export interface TestExecutorOptions {
  repetitionExecutor: RepetitionExecutionHandler;
}


export interface TestCaseExecutionOutput {
  testRun: TestRun;
  repetitions: TestRepetition[];
  results: TestResult[];
}

export interface TestCaseExecutionInput {
  testCase: TestCase;
  testRun: TestRun;
  workerId: string;
}

export class TestExecutor {
  private readonly repetitionExecutor: RepetitionExecutionHandler;

  constructor(options: TestExecutorOptions) {
    this.repetitionExecutor = options.repetitionExecutor;
  }

  async executeTestCase(
  input: TestCaseExecutionInput
): Promise<TestCaseExecutionOutput> {

  const { testCase, testRun, workerId } = input;

  const repetitions: TestRepetition[] = [];
  const results: TestResult[] = [];

  testRun.status = "running";
  testRun.startedAt = new Date().toISOString();

  for (
    let repetitionNumber = 1;
    repetitionNumber <= testRun.config.repetitions;
    repetitionNumber++
  ) {
    const repetitionStartedAt = new Date().toISOString();

    const repetition: TestRepetition = {
      id: randomUUID(),
      testRunId: testRun.id,
      testCaseId: testCase.id,
      repetitionNumber,
      workerId,
      status: "running",
      startedAt: repetitionStartedAt
    };

    repetitions.push(repetition);

    try {
      const result = await this.repetitionExecutor.execute(
        testCase,
        testRun,
        repetition
      );

      repetition.resultId = result.id;
      repetition.status = "completed";
      repetition.completedAt = new Date().toISOString();

      results.push(result);

    } catch (error) {
      const completedAt = new Date().toISOString();

      const errorResult: TestResult = {
        id: randomUUID(),
        testRunId: testRun.id,
        testRepetitionId: repetition.id,
        testCaseId: testCase.id,
        status: "error",
        evaluationSummary: {
          totalChecks: 0,
          passedChecks: 0,
          failedChecks: 0,
          inconclusiveChecks: 0
        },
        startedAt: repetitionStartedAt,
        completedAt,
        evaluationDetails: [],
        error: {
          code: "REPETITION_EXECUTION_ERROR",
          message: error instanceof Error
            ? error.message
            : String(error),
          stage: "repetition"
        }
      };

      repetition.resultId = errorResult.id;
      repetition.status = "failed";
      repetition.completedAt = completedAt;

      results.push(errorResult);
    }
  }

  const hasExecutionErrors = results.some(
  (result) => result.status === "error"
);

  testRun.status = hasExecutionErrors
    ? "failed"
    : "completed";

    testRun.completedAt = new Date().toISOString();

    return {
      testRun,
      repetitions,
      results
  };
}
}