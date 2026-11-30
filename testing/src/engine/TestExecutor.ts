
import { randomUUID } from "node:crypto";

import type { ExecutionContext } from "../models/ExecutionContext.js";
import type { InstanceContext } from "../models/InstanceContext.js";
import type { StateSnapshot } from "../models/StateSnapshot.js";
import type { TestCase } from "../models/TestCase.js";
import type { TestRepetition } from "../models/TestRepetition.js";
import { buildResultSummaries, type TestResult } from "../models/TestResult.js";
import type { TestRun } from "../models/Testrun.js";

import type { StateIsolator } from "../isolation/StateIsolator.js";
import { errorText, log } from "../logging/RunLog.js";

export interface ExecutionContextFactory {
  create(input: {
    testCase: TestCase;
    testRun: TestRun;
    repetition: TestRepetition;
    instance: InstanceContext;
  }): Promise<ExecutionContext>;
}

export interface BeforeSnapshotProvider {
  capture(input: {
    instance: InstanceContext;
    testRunId: string;
    repetitionId: string;
    signal: AbortSignal;
  }): Promise<StateSnapshot>;
}

export interface RepetitionExecutionHandler {
  execute(
    testCase: TestCase,
    testRun: TestRun,
    repetition: TestRepetition,
    executionContext: ExecutionContext,
    beforeSnapshot: StateSnapshot,
    instance: InstanceContext,
    signal: AbortSignal,
  ): Promise<TestResult>;

  releaseTestRun?(testRunId: string): void | Promise<void>;
}

export interface TestExecutorOptions {
  repetitionExecutor: RepetitionExecutionHandler;
  stateIsolator: StateIsolator;
  executionContextFactory: ExecutionContextFactory;
  beforeSnapshotProvider: BeforeSnapshotProvider;
  /** "full" (default) restarts core and wipes its databases; "session" only reverts Anvil. */
  isolationMode?: (testCase: TestCase) => "session" | "full";
}

export interface TestCaseExecutionOutput {
  testRun: TestRun;
  repetitions: TestRepetition[];
  results: TestResult[];
  instance: InstanceContext;
}

export interface TestCaseExecutionInput {
  testCase: TestCase;
  testRun: TestRun;
  instance: InstanceContext;
  signal?: AbortSignal;
}

export class TestExecutor {
  private readonly repetitionExecutor: RepetitionExecutionHandler;
  private readonly stateIsolator: StateIsolator;
  private readonly isolationMode: (testCase: TestCase) => "session" | "full";
  private readonly executionContextFactory: ExecutionContextFactory;
  private readonly beforeSnapshotProvider: BeforeSnapshotProvider;

  constructor(options: TestExecutorOptions) {
    if (!options?.repetitionExecutor) {
      throw new Error("A repetition executor is required.");
    }

    if (!options.stateIsolator) {
      throw new Error("A state isolator is required.");
    }

    if (!options.executionContextFactory) {
      throw new Error("An execution context factory is required.");
    }

    if (!options.beforeSnapshotProvider) {
      throw new Error("A before-snapshot provider is required.");
    }

    this.repetitionExecutor = options.repetitionExecutor;
    this.stateIsolator = options.stateIsolator;
    this.isolationMode = options.isolationMode ?? (() => "full");
    this.executionContextFactory = options.executionContextFactory;
    this.beforeSnapshotProvider = options.beforeSnapshotProvider;
  }

  private validateExecutionInput(input: TestCaseExecutionInput): void {
    if (!input || typeof input !== "object") {
      throw new Error("Test execution input must be provided.");
    }

    const { testCase, testRun, instance } = input;

    if (!testCase || !testRun || !instance) {
      throw new Error(
        "Test case, test run and worker instance are required.",
      );
    }

    if (!testCase.id?.trim() || !testRun.id?.trim()) {
      throw new Error("Valid test case and test run IDs are required.");
    }

    if (testRun.testCaseId !== testCase.id) {
      throw new Error(
        "Test run does not belong to the provided test case.",
      );
    }

    if (!instance.id?.trim() || !instance.workerId?.trim()) {
      throw new Error("A valid worker instance is required.");
    }

    if (instance.status !== "ready" && instance.status !== "busy") {
      throw new Error(
        `Worker "${instance.workerId}" is not available for execution.`,
      );
    }

    if (testRun.status !== "pending") {
      throw new Error(
        `Cannot execute test run "${testRun.id}" with status "${testRun.status}".`,
      );
    }

    if (
      !Number.isInteger(testRun.config.repetitions) ||
      testRun.config.repetitions <= 0
    ) {
      throw new Error("Repetition count must be a positive integer.");
    }

    if (
      testRun.totalRepetitions !== testRun.config.repetitions
    ) {
      throw new Error(
        "Total repetitions do not match the test run configuration.",
      );
    }
  }

  private createErrorResult(
    testCase: TestCase,
    testRun: TestRun,
    repetition: TestRepetition,
    startedAt: string,
    error: unknown,
  ): TestResult {
    return {
      id: randomUUID(),
      testRunId: testRun.id,
      testRepetitionId: repetition.id,
      testCaseId: testCase.id,
      status: "error",
      ...buildResultSummaries([]),
      startedAt,
      completedAt: new Date().toISOString(),
      evaluationDetails: [],
      error: {
        code: "REPETITION_EXECUTION_ERROR",
        message: error instanceof Error ? error.message : String(error),
        stage: "repetition",
      },
    };
  }

  async executeTestCase(
    input: TestCaseExecutionInput,
  ): Promise<TestCaseExecutionOutput> {
    this.validateExecutionInput(input);

    const { testCase, testRun } = input;
    const signal = input.signal ?? new AbortController().signal;

    let currentInstance = input.instance;

    const repetitions: TestRepetition[] = [];
    const results: TestResult[] = [];

    let hasExecutionErrors = false;

    testRun.status = "running";
    testRun.startedAt = new Date().toISOString();

    try {
      for (
        let repetitionNumber = 1;
        repetitionNumber <= testRun.config.repetitions;
        repetitionNumber++
      ) {
        if (signal.aborted) {
          break;
        }

        const startedAt = new Date().toISOString();

        const repetition: TestRepetition = {
          id: randomUUID(),
          testRunId: testRun.id,
          testCaseId: testCase.id,
          repetitionNumber,
          workerId: currentInstance.workerId,
          status: "running",
          startedAt,
        };

        repetitions.push(repetition);
        log(`--- repetition ${repetitionNumber}/${testRun.config.repetitions} start (id ${repetition.id})`);

        try {
          if (testRun.config.resetStateBeforeEachRepetition) {
            const mode = this.isolationMode(testCase);
            log(`state reset mode: ${mode}`);
            const isolate = mode === "session"
              ? this.stateIsolator.isolateSession.bind(this.stateIsolator)
              : this.stateIsolator.isolate.bind(this.stateIsolator);
            const isolationResult = await isolate({
              instance: currentInstance,
              testRunId: testRun.id,
              repetitionId: repetition.id,
              signal,
            });

            currentInstance = isolationResult.instance;
            log(`state reset done: ${isolationResult.completedSteps.join(" -> ")}`);
          }

          if (signal.aborted) {
            throw new Error("Repetition execution was cancelled.");
          }

          const executionContext =
            await this.executionContextFactory.create({
              testCase,
              testRun,
              repetition,
              instance: currentInstance,
            });

          const beforeSnapshot =
            await this.beforeSnapshotProvider.capture({
              instance: currentInstance,
              testRunId: testRun.id,
              repetitionId: repetition.id,
              signal,
            });

          log(`before snapshot: ${beforeSnapshot.captureStatus}`);

          if (signal.aborted) {
            throw new Error("Repetition execution was cancelled.");
          }

          const result = await this.repetitionExecutor.execute(
            testCase,
            testRun,
            repetition,
            executionContext,
            beforeSnapshot,
            currentInstance,
            signal,
          );

          if (
            !result ||
            !result.id?.trim() ||
            result.testRunId !== testRun.id ||
            result.testRepetitionId !== repetition.id ||
            result.testCaseId !== testCase.id
          ) {
            throw new Error(
              `Invalid result returned for repetition "${repetition.id}".`,
            );
          }

          repetition.resultId = result.id;
          repetition.status = "completed";
          repetition.completedAt = new Date().toISOString();

          results.push(result);
          log(
            `--- repetition ${repetitionNumber} result: ${result.status.toUpperCase()} ` +
            `(checks ${result.evaluationSummary.passedChecks}/${result.evaluationSummary.totalChecks} passed, ` +
            `${result.evaluationSummary.failedChecks} failed, ${result.evaluationSummary.inconclusiveChecks} inconclusive)`,
            result.status === "passed" ? "INFO" : "WARN",
          );
          for (const check of result.evaluationDetails) {
            log(`    [${check.status.toUpperCase()}] ${check.checkName}${check.message ? ` - ${check.message}` : ""}`, check.status === "failed" ? "WARN" : "INFO");
          }

          if (result.status === "error") {
            hasExecutionErrors = true;
          }
        } catch (error) {
          log(`--- repetition ${repetitionNumber} ERROR: ${errorText(error)}`, "ERROR");
          const result = this.createErrorResult(
            testCase,
            testRun,
            repetition,
            startedAt,
            error,
          );

          repetition.resultId = result.id;
          repetition.completedAt = result.completedAt;

          if (signal.aborted) {
            repetition.status = "cancelled";
          } else {
            repetition.status = "failed";
            hasExecutionErrors = true;
          }

          results.push(result);

          if (signal.aborted) {
            break;
          }
        }
      }

      testRun.status = signal.aborted
        ? "cancelled"
        : hasExecutionErrors
          ? "failed"
          : "completed";

      return {
        testRun,
        repetitions,
        results,
        instance: currentInstance,
      };
    } finally {
      testRun.completedAt = new Date().toISOString();
      await this.repetitionExecutor.releaseTestRun?.(testRun.id);
    }
  }
}
