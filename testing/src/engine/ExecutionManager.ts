import type { FrameworkConfig } from "../config/FrameworkConfig.js";
import type { EnvironmentConfig } from "../config/EnvironmentConfig.js";
import type { TestCase } from "../models/TestCase.js";
import type { TestRun } from "../models/Testrun.js";

import { randomUUID } from "node:crypto";
import type { TestExecutor } from "./TestExecutor.js";
import type { TestRunConfig } from "../models/Testrun.js";


export interface TestCaseDispatcher {
  execute(input: {
    testCase: TestCase;
    testRun: TestRun;
    testExecutor: TestExecutor;
    frameworkConfig: FrameworkConfig;
    environmentConfig: EnvironmentConfig;
  }): Promise<TestRun>;
}

export interface TestSuiteScheduler {
  schedule(
    testCases: TestCase[],
    testRuns: TestRun[],
    testExecutor: TestExecutor,
    frameworkConfig: FrameworkConfig,
    environmentConfig: EnvironmentConfig
  ): Promise<TestRun[]>;
}

export interface ExecutionManagerOptions {
  testExecutor: TestExecutor;
  scheduler:TestSuiteScheduler;
}

export class ExecutionManager {
  private readonly testExecutor: TestExecutor;
  private readonly scheduler: TestSuiteScheduler;
  constructor(options: ExecutionManagerOptions) {
    this.testExecutor = options.testExecutor;
    this.scheduler=options.scheduler;
  }
  async execute(
  testCases: TestCase[],
  frameworkConfig: FrameworkConfig,
  environmentConfig: EnvironmentConfig
): Promise<TestRun[]> {
  const testRuns: TestRun[] = testCases.map((testCase) => {
    const testRunConfig: TestRunConfig = {
      // Precedence: test case > suite (applied by the suite loader) > framework config.
      repetitions: testCase.repetitions ?? frameworkConfig.repetitions,
      maxWorkers: frameworkConfig.maxWorkers,
      resetStateBeforeEachRepetition: true,
      freshAgentContext: true
    };

    return {
      id: randomUUID(),
      testCaseId: testCase.id,
      status: "pending",
      totalRepetitions: testRunConfig.repetitions,
      config: testRunConfig
    };
  });

  return this.scheduler.schedule(
    testCases,
    testRuns,
    this.testExecutor,
    frameworkConfig,
    environmentConfig
  );
}
}