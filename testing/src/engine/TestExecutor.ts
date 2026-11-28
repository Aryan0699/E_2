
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
  signal?: AbortSignal;
}

export class TestExecutor {
  private readonly repetitionExecutor: RepetitionExecutionHandler;

  constructor(options: TestExecutorOptions) {
    this.repetitionExecutor = options.repetitionExecutor;
  }

  private validateExecutionInput(
    input: TestCaseExecutionInput
  ): void {
    if (!input || typeof input !== "object") {
      throw new Error(
        "Test execution input must be provided."
      );
    }

    const { testCase, testRun, workerId } = input;

    if (!testCase || !testRun) {
      throw new Error(
        "Test case and test run are required."
      );
    }

    if (!testCase.id?.trim()) {
      throw new Error(
        "Test case ID is required."
      );
    }

    if (!testRun.id?.trim()) {
      throw new Error(
        "Test run ID is required."
      );
    }

    if (testRun.testCaseId !== testCase.id) {
      throw new Error(
        "Test run does not belong to the provided test case."
      );
    }

    if (!workerId?.trim()) {
      throw new Error(
        "A valid worker ID must be assigned before execution."
      );
    }

    const repetitions = testRun.config?.repetitions;

    if (
      !Number.isInteger(repetitions) ||
      repetitions <= 0
    ) {
      throw new Error(
        "Test run must have a positive integer repetition count."
      );
    }

    if (
      typeof testRun.config.resetStateBeforeEachRepetition !== "boolean" ||
      typeof testRun.config.freshAgentContext !== "boolean"
    ) {
      throw new Error(
        "Test run must define valid state-reset and agent-context settings."
      );
    }

    if (
      !Number.isInteger(testRun.config.maxWorkers) ||
      testRun.config.maxWorkers <= 0
    ) {
      throw new Error(
        "Test run must have a positive integer maxWorkers value."
      );
    }

    if (testRun.totalRepetitions !== repetitions) {
      throw new Error(
        "Total repetitions do not match the test run configuration."
      );
    }
  }

  async executeTestCase(
    input: TestCaseExecutionInput
  ): Promise<TestCaseExecutionOutput> {
    this.validateExecutionInput(input);

    const { testCase, testRun, workerId } = input;

    if (testRun.status !== "pending") {
      throw new Error(
        `Cannot execute test run "${testRun.id}" because its status is "${testRun.status}". Only pending runs can be executed.`
      );
    }

    const repetitions: TestRepetition[] = [];
    const results: TestResult[] = [];

    testRun.status = "running";
    testRun.startedAt = new Date().toISOString();

    for (
      let repetitionNumber = 1;
      repetitionNumber <= testRun.config.repetitions;
      repetitionNumber++
    ) {
      if (input.signal?.aborted) {
        testRun.status = "cancelled";
        testRun.completedAt = new Date().toISOString();
        break;
      }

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

        if (
          !result ||
          !result.id?.trim() ||
          result.testRunId !== testRun.id ||
          result.testRepetitionId !== repetition.id ||
          result.testCaseId !== testCase.id
        ) {
          throw new Error(
            `Repetition executor returned an invalid result for repetition "${repetition.id}".`
          );
        }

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

    testRun.status = input.signal?.aborted
      ? "cancelled"
      : hasExecutionErrors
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
